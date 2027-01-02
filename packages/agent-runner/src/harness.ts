import type {
  EnvEntry,
  HarnessCapabilities,
  Harness as HarnessId,
  TranscriptEvent,
  TurnOutcome,
  TurnStart,
} from "@holographic-donkey/protocol";

// The harness interface of the agent runner (#1035 part 2, #1064). A harness
// is the CLI that runs the turns of a thread, such as Claude Code. The runner
// keeps the parts that all harnesses share: `setpriv`, the env file, `PATH`,
// the cgroup, the turn log, the replay, `turn.dropped`, and the `turn.*`
// channel. A harness gives only what is its own: the command of one turn, the
// translation of its output to `TranscriptEvent`s, and the turn outcome.

/** What the runner knows of one turn when it asks a harness for its plan. */
export interface HarnessTurnContext {
  /** The HOME that the harness runs with. */
  home: string | undefined;
  /**
   * True for the handoff turn (#1091): the harness starts with no tools and
   * no MCP servers. That turn reads an old transcript, which can hold text
   * from repos and tools, and its events do not go to the timeline.
   */
  noTools?: true;
}

/** A file that the runner must write before it starts the harness. */
export interface HarnessFile {
  /** An absolute path. */
  path: string;
  content: string;
}

/** The process of one turn. */
export interface HarnessPlan {
  /** The executable. */
  command: string;
  /** Its arguments. Never a secret: argv is visible to other processes. */
  args: string[];
  /**
   * Environment values of the harness. They come after the runner's own
   * environment, and before `HD_THREAD_ID` and `HD_TURN_ID`. The runner
   * removes the credential variables after them.
   */
  env: Record<string, string>;
  /** Names that the runner removes from the environment, such as a variable that wins over a flag. */
  unsetEnv: string[];
  /** The text that the runner writes to stdin. */
  stdin: string;
  /**
   * True: the runner closes stdin after it wrote `stdin`, for a harness that
   * reads stdin to its end before it starts, such as pi. Absent: stdin stays
   * open until `inputDone()`.
   */
  endStdin?: true;
  /** Files to write before the start. */
  files: HarnessFile[];
}

/** What a harness gets to rebuild a session from a transcript (#1061, #1088). */
export interface HarnessSeedInput {
  /** The events of the thread's transcript, in the order of its pages. */
  events: readonly TranscriptEvent[];
  /** The harness that made the transcript, or its last part. */
  fromHarness: HarnessId;
  /** The HOME that the harness runs with. */
  home: string | undefined;
}

/**
 * A rebuilt session: the runner writes `files`, runs `run` if it is set,
 * then resumes `sessionId`.
 */
export interface HarnessSeed {
  sessionId: string;
  /** Files to write as the harness's user. Each path is absolute and new. */
  files: HarnessFile[];
  /**
   * A command that the runner runs as the harness's user after it wrote
   * `files`, such as `opencode import` (#1089). It gets the environment of
   * a server: no credential variable, no `HD_TURN_ID`, and no env file
   * entries. Its stdout and stderr are dropped. The seed fails if it does
   * not exit with 0.
   */
  run?: Pick<HarnessPlan, "command" | "args" | "env" | "unsetEnv">;
}

/** How the process of a turn ended. */
export interface HarnessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True if the process never started, such as for a missing executable. */
  spawnFailed: boolean;
}

/**
 * One harness. `S` is the state of one turn, which only the harness reads.
 * The methods use method syntax, so a `Harness<S>` is a `Harness<unknown>`.
 */
export interface Harness<S = unknown> {
  /** A process harness: one process for each turn. Absent means `process`. */
  kind?: "process";
  id: HarnessId;
  /** The pinned version, such as `2.1.337`. */
  version: string;
  /** The name in diagnostics and failed reasons, such as `Claude Code`. */
  name: string;
  capabilities: HarnessCapabilities;
  /** The process of one turn. No secret goes into `args`. */
  plan(turn: TurnStart, ctx: HarnessTurnContext): HarnessPlan;
  /** A new state for one turn. `log` is the runner's diagnostics: never a value or message text. */
  newState(log: (message: string) => void): S;
  /**
   * One line of the harness output, as zero or more transcript events. The
   * runner sends them as one `turn.event` in the `events` shape. It sends
   * only the first `TRANSCRIPT_EVENTS_MAX`, and no `turn.event` for none.
   */
  translate(line: string, state: S): TranscriptEvent[];
  /** True when the turn is done, so the runner closes stdin. */
  inputDone(state: S): boolean;
  /** The outcome of the turn when the process ended by itself. */
  outcome(state: S, exit: HarnessExit): TurnOutcome;
  /**
   * Rebuilds a new session from the HD transcript of a seed turn (#1061,
   * #1088). It leaves out every thinking block, and maps each tool call by
   * `toolKind`. The files hold only transcript content, never a credential.
   * A harness without this method cannot run a seed turn.
   */
  seed?(input: HarnessSeedInput): HarnessSeed;
  /** The folders under `home` that a backup must keep, such as the session files. */
  sessionPaths(home: string): string[];
}

// A server harness (#1066), such as `opencode serve`: one long-lived process
// for each husk, with an HTTP API, and many turns on it. The runner keeps
// what it keeps for a process harness: `setpriv`, `PATH`, the cgroup, the
// turn token, the turn log, the replay, and the `turn.*` channel. It starts
// the server when the first turn of the harness comes, and starts it again
// at the next turn after the server died. The harness gives the process of
// the server, a health check, and the turns on it.

/** What the runner gives a server harness to plan its process. */
export interface HarnessServerContext {
  /** The HOME that the server runs with. */
  home: string | undefined;
  /** A free loopback port for the server. */
  port: number;
}

/** The process of a server. */
export interface HarnessServerPlan {
  command: string;
  /** Never a secret: argv is visible to other processes. */
  args: string[];
  /**
   * Environment values of the server. The runner removes the credential
   * variables, `HD_TURN_ID`, and `HD_THREAD_ID` after them: the server is
   * not the process of one turn.
   */
  env: Record<string, string>;
  unsetEnv: string[];
  /** The origin of the HTTP API, such as `http://127.0.0.1:4096`. */
  url: string;
  /** The `Authorization` header value of each request to the server. */
  authorization: string;
  /** Removes what the plan made, such as a plugin file. The runner calls it when the server ended. */
  cleanup(): void;
}

/** A running server, as the harness sees it. */
export interface HarnessServer {
  url: string;
  authorization: string;
  /**
   * The environment that the runner gave the server, with no credential
   * variable and no turn ID. It can hold values: never put it, or a value
   * made from it, into a log, an event, or an error text.
   */
  env: Readonly<Record<string, string>>;
  /**
   * Writes one JSON line to the server's stdin, which only the runner holds.
   * The line can hold a turn token: it goes only into the pipe, never into
   * argv, a file, a log, or an event.
   */
  control(message: unknown): void;
  /** Tells the runner that the server cannot go on, such as a lost event stream. The runner stops it. */
  fail(reason: string): void;
}

/** One turn on a server. */
export interface ServerTurnInput {
  start: TurnStart;
  /** The turn token from `apiKeyHelper`. Only for the control line. */
  token: string;
  /** The entries of the env file for the tools of the turn. */
  env: readonly EnvEntry[];
  /**
   * The handoff turn (#1091, #1187): the model request has no tools, also
   * no MCP tools, and the turn adds no MCP server. It resumes
   * `start.resumeSessionId`.
   */
  noTools?: true;
}

/** Where a server turn sends what it does. */
export interface ServerTurnSink {
  /** The transcript events of one server event, sent as one `turn.event`. */
  events(events: TranscriptEvent[]): void;
  /** Ends the turn. The runner ignores a call after the turn ended. */
  end(outcome: TurnOutcome): void;
  /** Diagnostics: never a value or message text. */
  log(message: string): void;
}

/** The runner's handle of a server turn. */
export interface ServerTurn {
  /** Asks the server to stop the turn, for `turn.stop`. */
  abort(): void;
  /** True when the server says the turn's session does not run any more. */
  readonly settled: boolean;
}

export interface ServerHarness {
  kind: "server";
  id: HarnessId;
  version: string;
  name: string;
  capabilities: HarnessCapabilities;
  /** The process of the server. It reads control lines on stdin. */
  serverPlan(ctx: HarnessServerContext): HarnessServerPlan;
  /** Resolves true when the server answers and is ready for turns. */
  connect(server: HarnessServer, signal: AbortSignal): Promise<boolean>;
  /** Starts one turn on a connected server. */
  runTurn(
    server: HarnessServer,
    turn: ServerTurnInput,
    sink: ServerTurnSink,
  ): ServerTurn;
  /** Tells the harness that the server ended, so it drops its state. */
  disconnect(server: HarnessServer): void;
  seed?(input: HarnessSeedInput): HarnessSeed;
  sessionPaths(home: string): string[];
}

/** A harness of either kind. */
export type AnyHarness = Harness | ServerHarness;
