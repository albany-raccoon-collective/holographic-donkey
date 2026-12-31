import type {
  Capacity,
  HuskSize,
  HuskState,
  JobError,
} from "@holographic-donkey/protocol";

/** How `wake` waits for the guest. */
export interface WakeOptions {
  /** How long the wait for the guest's agent lasts. Default: the driver's boot limit. */
  guestTimeoutMs?: number;
}

/** Who a command in a husk runs as. */
export type HuskUser = "root" | "husk";

export interface ExecOptions {
  user: HuskUser;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Written to the command's stdin, which is then closed. */
  stdin?: string | Uint8Array;
}

export interface ExecOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A long-lived process in a husk, such as the token relay bridge. */
export interface HuskProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  /** Resolves once the data is handed to the process. */
  write(data: Uint8Array | string): Promise<void>;
  kill(): void;
  readonly exited: Promise<number>;
  /**
   * Resolves after the process exits: true if the driver lost its
   * connection to Incus, so the process did not end by itself (#800). See
   * isIncusLost. A driver without it never loses Incus.
   */
  readonly incusLost?: Promise<boolean>;
}

/** A terminal's size in columns and rows. */
export interface TerminalSize {
  cols: number;
  rows: number;
}

/** A process in a PTY in a husk, such as an attached tmux client. */
export interface HuskTerminal extends HuskProcess {
  /** Sets the PTY's size, so the process gets SIGWINCH. */
  resize(cols: number, rows: number): void;
  /**
   * How long the last pause for back pressure lasted, in ms, or 0 if there
   * was none. See spawnTerminal.
   */
  readonly lastPauseMs: number;
}

/** The message of a thrown value, for a log line or an error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last `max` characters of a trimmed text, for a log line or an error. */
export function tailText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `...${trimmed.slice(-max)}` : trimmed;
}

/** Why a command failed: its stderr, or its exit code if stderr is empty. */
export function outputError(output: ExecOutput): string {
  return output.stderr.trim() || `exit code ${output.exitCode}`;
}

/** The close reason of a channel whose `incus exec` lost Incus (#800). */
export const INCUS_LOST_REASON = (huskId: string): string =>
  `Incus lost the connection to husk ${huskId}.`;

/** How much of the end of a process's stderr isIncusLost reads. */
export const STDERR_TAIL_BYTES = 4 * 1024;

/** The exit code of an `incus exec` that lost its connection to Incus. */
const INCUS_LOST_EXIT_CODE = 255;

/** The last line of `text` that is not empty, without spaces at its ends. */
function lastLine(text: string): string {
  const lines = text.split(/\r?\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line) return line;
  }
  return "";
}

/**
 * True if an `incus exec` that ended with `exitCode` and `stderr` lost its
 * connection to Incus (#800), and the command in the husk did not exit. A
 * command in a husk can also exit with 255, so the last line of stderr must
 * also be one of the Incus client's errors: the event listener's connection
 * was lost (incusd stopped during the exec), the daemon is not started
 * (incusd was down at the start), or a connection to the API (`/1.0`) or to
 * its Unix socket was refused.
 */
export function isIncusLost(exitCode: number, stderr: string): boolean {
  if (exitCode !== INCUS_LOST_EXIT_CODE) return false;
  const line = lastLine(stderr);
  return (
    line.startsWith("Error: Lost connection to the event listener") ||
    line.startsWith("Error: The incus daemon doesn't appear to be started") ||
    (line.includes("connect: connection refused") &&
      (line.includes("/1.0") || line.includes("unix.socket")))
  );
}

/**
 * What `exec` throws when Incus lost the connection to the husk (#800). It
 * is not a JobFailure, so the job fails with an Incus error and not with the
 * command's exit code.
 */
export class IncusLostError extends Error {
  constructor(
    readonly huskId: string,
    stderr: string,
  ) {
    super(`${INCUS_LOST_REASON(huskId)} ${lastLine(stderr)}`);
  }
}

/** Keeps the last STDERR_TAIL_BYTES bytes of a stream of chunks. */
export class Tail {
  private bytes = new Uint8Array(0);

  push(chunk: Uint8Array): void {
    const joined = new Uint8Array(this.bytes.length + chunk.length);
    joined.set(this.bytes);
    joined.set(chunk, this.bytes.length);
    this.bytes = joined.slice(-STDERR_TAIL_BYTES);
  }

  text(): string {
    return new TextDecoder().decode(this.bytes);
  }
}

/** A job that fails with one of the contract's error codes. */
export class JobFailure extends Error {
  constructor(
    readonly code: JobError["code"],
    message: string,
    readonly reason?: JobError["reason"],
  ) {
    super(message);
  }
}

/**
 * Drives the VMs on one host. The host agent keeps each husk's state and
 * decides which actions are allowed; the driver only runs them. The Incus
 * driver is in incus.ts, and tests use FakeDriver from fake-driver.ts.
 */
export interface HuskDriver {
  /** Every husk on the host, read at startup. */
  list(): Promise<{ huskId: string; state: HuskState }[]>;
  /** What the host has room for. Paused husks count as using their memory. */
  capacity(): Promise<Capacity>;
  /** Copies `template`, starts the copy, and resolves once it runs commands. */
  spawn(huskId: string, template: string, size: HuskSize): Promise<void>;
  /**
   * Gives the guest's free memory back to the host before a pause (#156):
   * drops the guest's page cache, compacts its memory, and waits while the
   * guest reports the free pages through the balloon device. Best effort:
   * the caller logs a failure and pauses all the same.
   */
  reclaim(huskId: string): Promise<void>;
  pause(huskId: string): Promise<void>;
  /**
   * Resumes a paused husk or starts a stopped one, and resolves once it runs
   * commands. `guestTimeoutMs` sets how long it waits for the guest, in
   * place of the driver's boot limit, such as in a `stop` (#1052).
   */
  wake(huskId: string, options?: WakeOptions): Promise<void>;
  /**
   * Writes the guest's data to its disk, then stops the VM at once, as
   * `incus stop --force` does, unless it is stopped already. Then shrinks its quota: saves its size and sets it to
   * 256 MiB and 1 CPU. `wake` sets the saved size back before the VM starts, and
   * throws JobFailure `no-capacity` if the project has no room for it.
   */
  stop(huskId: string): Promise<void>;
  remove(huskId: string): Promise<void>;
  /** Runs a command to its end. Throws JobFailure `timeout` after `timeoutMs`. */
  exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput>;
  /** Starts a long-lived process with piped stdin and stdout. */
  open(huskId: string, command: string[], user: HuskUser): HuskProcess;
  /**
   * Starts a process as `husk` in a PTY of `size`, in the repo, with
   * `TERM=xterm-256color`. Its stdout is the PTY's output.
   */
  openTerminal(
    huskId: string,
    command: string[],
    size: TerminalSize,
  ): HuskTerminal;
}

/**
 * Wraps a local process as a HuskProcess. The Incus driver runs `incus exec`
 * with it. Its stderr goes on to the host agent's stderr, and its last
 * STDERR_TAIL_BYTES bytes are kept for `incusLost`.
 */
export function spawnProcess(argv: string[]): HuskProcess {
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const tail = new Tail();
  const stderrRead = (async () => {
    try {
      for await (const chunk of child.stderr) {
        tail.push(chunk);
        process.stderr.write(chunk);
      }
    } catch {
      // A read error leaves the tail as it is.
    }
  })();
  return {
    stdout: child.stdout,
    async write(data) {
      child.stdin.write(data);
      await child.stdin.flush();
    },
    kill() {
      child.kill();
    },
    exited: child.exited,
    incusLost: Promise.all([child.exited, stderrRead]).then(([code]) =>
      isIncusLost(code, tail.text()),
    ),
  };
}

/** Output that a terminal holds before it pauses its process. */
const TERMINAL_HIGH_WATER_BYTES = 64 * 1024;

/**
 * Runs a local process in a Bun PTY as a HuskTerminal. The Incus driver runs
 * `incus exec -t` with it, so a resize reaches the PTY in the husk.
 *
 * A Bun PTY reads its output at once and cannot stop. So when the reader
 * falls behind by TERMINAL_HIGH_WATER_BYTES, this stops the process with
 * SIGSTOP, and continues it with SIGCONT when the reader wants more. A
 * stopped `incus exec` stops reading from the husk, so tmux in the husk
 * waits too. After a stop of about 30 s, `incus exec` ends with exit code 1
 * when it continues (20 s worked), so a very slow reader loses the attach,
 * not the session.
 */
export function spawnTerminal(
  argv: string[],
  { cols, rows }: TerminalSize,
): HuskTerminal {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  let paused = false;
  let pausedAt = 0;
  let lastPauseMs = 0;
  // `incus exec -t` writes its errors to the PTY, so keep the output's end.
  const tail = new Tail();
  let ptyEnded!: () => void;
  const ptyEnd = new Promise<void>((resolve) => {
    ptyEnded = resolve;
  });
  const resume = () => {
    if (!paused) return;
    paused = false;
    lastPauseMs = Date.now() - pausedAt;
    child.kill("SIGCONT");
  };
  const stdout = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
      },
      pull: resume,
      cancel: resume,
    },
    new ByteLengthQueuingStrategy({ highWaterMark: TERMINAL_HIGH_WATER_BYTES }),
  );
  const child = Bun.spawn(argv, {
    terminal: {
      cols,
      rows,
      data(_terminal, data) {
        if (ended) return;
        tail.push(data);
        output.enqueue(data);
        if (!paused && (output.desiredSize ?? 1) <= 0) {
          paused = true;
          pausedAt = Date.now();
          child.kill("SIGSTOP");
        }
      },
      // The PTY has no more output, so the stream ends.
      exit() {
        if (ended) return;
        ended = true;
        output.close();
        ptyEnded();
      },
    },
  });
  const terminal = child.terminal as Bun.Terminal;
  return {
    stdout,
    async write(data) {
      if (terminal.closed) throw new Error("the terminal is closed");
      terminal.write(data);
    },
    resize(cols, rows) {
      if (!terminal.closed) terminal.resize(cols, rows);
    },
    get lastPauseMs() {
      return lastPauseMs;
    },
    kill() {
      // A stopped process does not act on SIGTERM until it continues.
      resume();
      child.kill();
    },
    exited: child.exited,
    incusLost: Promise.all([child.exited, ptyEnd]).then(([code]) =>
      isIncusLost(code, tail.text()),
    ),
  };
}
