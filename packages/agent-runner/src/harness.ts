import type {
  ClaudeCodeEvent,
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

/** A rebuilt session: the runner writes `files`, then resumes `sessionId`. */
export interface HarnessSeed {
  sessionId: string;
  /** Files to write as the harness's user. Each path is absolute and new. */
  files: HarnessFile[];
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
  /** One line of the harness output, as zero or more transcript events. */
  translate(line: string, state: S): TranscriptEvent[];
  /**
   * The Claude Code event of one output line, or undefined if the line is
   * not one. It updates the state as `translate()` does. Until #1140, the
   * runner sends each `turn.event` in the old `event` shape, with this
   * event, and not the `translate()` result: the control plane masks
   * secrets in the whole line before `fromClaudeCode()` cuts text, so a
   * secret that crosses a cut stays masked. A harness without this method
   * sends no `turn.event` until the runner sends the `events` shape.
   */
  claudeCodeEvent?(line: string, state: S): ClaudeCodeEvent | undefined;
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
