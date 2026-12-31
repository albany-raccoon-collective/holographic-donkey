import {
  type Backup,
  type ControlPlaneMessage,
  decodeControlPlaneMessage,
  decodeStreamFrame,
  type EnvEntry,
  type EnvError,
  type EnvRequest,
  encodeControl,
  type Frame,
  type HostMessage,
  HUSK_ENV_PATH,
  HUSK_PAUSED_REASON,
  HUSK_STOPPED_REASON,
  type HuskMcp,
  type HuskMcpResult,
  type HuskState,
  type HuskWake,
  type HuskWakeResult,
  type InstanceKind,
  isReservedEnvName,
  type Job,
  type JobMessage,
  type JobOutput,
  type JobResult,
  LineDecoder,
  type McpServerName,
  PortalUrlPatternSchema,
  PROTOCOL_VERSION,
  parseRelayTurnIdHeader,
  RELAY_BAD_REQUEST_STATUS,
  type RegisterAccepted,
  type RegisterRejected,
  type RelayMcpBody,
  RelayMcpBodySchema,
  RelayTokenRequestSchema,
  RelayWakeRequestSchema,
  relayMcpStatus,
  relayWakeStatus,
  type ServicesReport,
  ServicesReportSchema,
  StreamChannel,
  type StreamOpen,
  TERMINAL_TMUX_SOCKET,
  type TokenRequest,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import {
  errorMessage,
  type HuskDriver,
  type HuskProcess,
  type HuskTerminal,
  INCUS_LOST_REASON,
  IncusLostError,
  JobFailure,
  type TerminalSize,
  tailText,
} from "./driver.ts";
import {
  cloneRepo,
  ENV_FILE_TIMEOUT_MS,
  HUSK_FILES,
  installHuskFiles,
  noRepoMessage,
  REPO_DIR,
  requireRepo,
  setGitIdentity,
  writeEnvFile,
  writeHuskIdentity,
} from "./husk-files.ts";
import { JobStore } from "./job-store.ts";
import {
  backupFile,
  DEFAULT_BACKUP_LIMIT_BYTES,
  DEFAULT_STATE_DIR,
  isUnbacked,
  markUnbacked,
  removeBackup,
  restoreBackup,
  restoreLogReason,
  runResume,
  stateBackupDir,
  unbackedFile,
  writeBackup,
} from "./lifecycle.ts";
import {
  buildProjectTemplate,
  pruneTemplates,
  type TemplateDriver,
} from "./template.ts";

/**
 * The relay socket in each husk, owned by the husk user with mode 0600.
 * The git credential helper and `apiKeyHelper` call `POST /token`, and
 * `hd-mcp` calls `POST /mcp` (#369), and `hd-wake` calls `POST /wake` (#771).
 */
export const RELAY_SOCKET = "/run/holographic-donkey/relay.sock";
/**
 * The agent runner's socket in each husk, owned by the `hd-runner` user. The
 * host agent connects to it as root; each `agent-events` channel is one
 * connection.
 */
export const RUNNER_SOCKET = "/run/holographic-donkey/agent-runner.sock";
/** How long the wake of a paused husk in a `stop` waits for the guest (#1052). */
export const DEFAULT_STOP_WAKE_TIMEOUT_MS = 120_000;
/**
 * How long the probe of the guest waits after the backup of a `stop`
 * failed (#1057).
 */
export const DEFAULT_STOP_PROBE_TIMEOUT_MS = 30_000;
/** The lock key for template builds. Husk IDs have no `:`, so no husk uses it. */
const BUILD_LOCK = "build:";
/** How long `hd-services ensure` may run after a spawn or a start. */
export const SERVICES_ENSURE_TIMEOUT_MS = 120_000;
/** The longest `hd-services watch` line the host agent reads. */
const SERVICES_LINE_MAX_BYTES = 256 * 1024;
/** The host agent sends at most one `husk.services` per husk in this time. */
export const SERVICES_REPORT_INTERVAL_MS = 1000;
/**
 * The reason a host agent gives when it closes a husk's channels for a
 * `delete`. The protocol's `HUSK_DELETED_REASON` is the text for a failed turn.
 */
export const HUSK_DELETED_CHANNEL_REASON = "The husk was deleted.";
/**
 * The start of the `no-capacity` message when the planned running count
 * (#408) has no room for one more awake husk. The error also has
 * `reason: "awake-limit"`, and the control plane reads only that (#419).
 */
export const AWAKE_LIMIT_MESSAGE =
  "The host has its planned number of awake husks";
/** The reason a host agent gives when it closes a husk's channels for a failed wake (#183). */
export const HUSK_WAKE_FAILED_CHANNEL_REASON = "The husk's wake failed.";
/**
 * The most open stream channels of each husk, of all kinds together (#175).
 * The control plane has a lower limit; this one is a second line of defense.
 */
export const MAX_HUSK_CHANNELS = 64;
/** The error of a nested Incus job on a container host (#809 part 2). */
export const nestedIncusMessage = (project: string): string =>
  `Project ${project} has nested Incus on, and this host runs container husks, which cannot run nested Incus. Only a VM host can build or run its husks.`;
export const TOO_MANY_CHANNELS_REASON = `The husk has too many open channels (limit ${MAX_HUSK_CHANNELS}).`;
export const NO_TERMINAL_REASON =
  "This husk was made from a template without the terminal. Start a new thread to get a husk with a terminal.";
export const TERMINAL_DOWN_REASON =
  "The terminal server in the husk (hd-terminal.service) does not answer.";
/**
 * Checks, as husk, that the husk has the terminal unit (exit code 3 if not)
 * and that its tmux server answers (exit code 4 if not). `-N` never starts a
 * server, so no tmux server runs outside the unit.
 */
const TERMINAL_CHECK = `test -f /etc/systemd/system/hd-terminal.service || exit 3
tmux -L ${TERMINAL_TMUX_SOCKET} -N list-sessions >/dev/null 2>&1 || exit 4`;
const TERMINAL_CHECK_TIMEOUT_MS = 10_000;
/** How much of a command's error text goes into a log line. */
const LOG_TAIL_CHARS = 500;
/**
 * A pause for back pressure this long can end `incus exec` when it continues
 * (20 s worked and 30 s did not on orb-vms), so an exit after it is a stall.
 */
const TERMINAL_STALL_MS = 20_000;
/**
 * How long a `POST /mcp` call waits for the control plane's answer, across
 * reconnects, before the relay answers 503 `unavailable` (#369).
 */
export const MCP_TIMEOUT_MS = 60_000;
/**
 * How long a `POST /wake` call waits for the control plane's answer, across
 * reconnects, before the relay answers 503 `unavailable` (#771). At the
 * timeout the host agent drops the wake, so it never goes to the control
 * plane after a later reconnect.
 */
export const WAKE_TIMEOUT_MS = 60_000;
/**
 * How often a registered host agent reads its capacity (#593) and the
 * Incus states of its husks (#1038).
 */
const CAPACITY_INTERVAL_MS = 60_000;

/** The states that a drift read changes, from and to (#1038). */
const DRIFT_STATES: ReadonlySet<HuskState> = new Set<HuskState>([
  "running",
  "paused",
  "stopped",
]);

/** A WebSocket close reason holds at most 123 bytes, so every channel close reason must fit. */
export const TERMINAL_STALLED_REASON =
  "The terminal stopped because the browser did not read its output for too long. Reconnect to attach again.";
/** `husk/connect.mjs --tcp` exits with this code when nothing listens on the port. */
export const NOTHING_LISTENS_EXIT_CODE = 2;

type TokenAnswer = TokenResponse["response"];
type TokenAsk = TokenRequest["request"];
type TurnIdFrom = HuskMcp["turnIdFrom"];
type McpAnswer = HuskMcpResult["response"];
type WakeAnswer = HuskWakeResult["response"];
/** The body of `env.response`, without `type` and `requestId`. */
type EnvAnswer =
  | {
      ok: true;
      entries: EnvEntry[];
      portalUrl: string | null;
      threadId: string | null;
    }
  | { ok: false; error: EnvError };
/** What a husk gets from `env.request`: its env file entries and the files of #162. */
type HuskEnv = Omit<Extract<EnvAnswer, { ok: true }>, "ok">;
type RegisterReply = RegisterAccepted | RegisterRejected;

/**
 * Reads the `turnIdHeader` of a relay line: each value of the header
 * `x-hd-turn-id` that the request had (#618). The relay sends the values as
 * Node got them, and the host agent checks them here.
 */
function relayTurnId(
  values: unknown,
): { ok: true; turnId: string | null } | { ok: false; message: string } {
  if (
    values !== undefined &&
    !(Array.isArray(values) && values.every((v) => typeof v === "string"))
  ) {
    return { ok: false, message: "The turn ID header is not valid." };
  }
  return parseRelayTurnIdHeader(values);
}

/** A checked `POST /mcp` body, split for `husk.mcp` (#920). */
interface RelayMcpCall {
  /** The `server` of the body, or undefined when it has none (`hd`). */
  server: McpServerName | undefined;
  /** The JSON text of the JSON-RPC message, without `server`. */
  message: string;
}

/**
 * Splits the relay body `text` for `husk.mcp` (#920). `parsed` is
 * `JSON.parse(text)`, and `checked` is `parsed` after `RelayMcpBodySchema`.
 * A body with no `server` goes on as `text`, unchanged. A body with
 * `server` goes on as the JSON text of `parsed` without `server`. The
 * message is built from `parsed` and not from `checked`, because a schema
 * parse can drop a key such as `__proto__` (#585 review), and `JSON.parse`
 * and the object spread keep it.
 */
function relayMcpCall(
  text: string,
  parsed: unknown,
  checked: RelayMcpBody,
): RelayMcpCall {
  if (!Object.hasOwn(parsed as object, "server")) {
    return { server: undefined, message: text };
  }
  const { server: _server, ...message } = parsed as Record<string, unknown>;
  return { server: checked.server, message: JSON.stringify(message) };
}

export interface HostAgentOptions {
  hostId: string;
  hostAgentVersion: string;
  driver: HuskDriver & TemplateDriver;
  /**
   * What the host's husks are, sent in each `register` (#56 D7). It must be
   * the kind of the driver. Default `vm`.
   */
  instanceKind?: InstanceKind;
  /** Default: a store in memory only. */
  store?: JobStore;
  /** Where `stop` writes backups. Default: `stateBackupDir(DEFAULT_STATE_DIR)`. */
  backupDir?: string;
  /** The size limit of one backup file. Default 100 MiB. */
  backupLimitBytes?: number;
  /**
   * The planned number of husks that run at the same time (#408), from
   * `HD_RUNNING_HUSKS`. The host agent then allows this many awake husks,
   * and one more while no template build runs, because the plan keeps room
   * for one build. Default: no limit.
   */
  runningHusks?: number;
  relaySocket?: string;
  runnerSocket?: string;
  /** How long a token or env request waits for an answer, across reconnects. Default 30 s. */
  tokenTimeoutMs?: number;
  /**
   * How long the wake of a paused husk in a `stop` waits for the guest
   * (#1052). Default `DEFAULT_STOP_WAKE_TIMEOUT_MS`. A wake for a turn
   * waits for the driver's boot limit.
   */
  stopWakeTimeoutMs?: number;
  /**
   * How long the probe `true` in the guest waits after the backup of a
   * `stop` failed (#1057). If it fails or times out, the guest does not
   * answer, and the stop force-stops the VM with no new backup. Default
   * `DEFAULT_STOP_PROBE_TIMEOUT_MS`.
   */
  stopProbeTimeoutMs?: number;
  /** How long a `POST /mcp` call waits for an answer, across reconnects. Default `MCP_TIMEOUT_MS`. */
  mcpTimeoutMs?: number;
  /** How long a `POST /wake` call waits for an answer, across reconnects. Default `WAKE_TIMEOUT_MS`. */
  wakeTimeoutMs?: number;
  /** How often the host agent reads the capacity while registered. Only tests change it. Default 60 s. */
  capacityIntervalMs?: number;
  /** The clock of the relay and watcher restarts. Only tests change it. */
  restartClock?: RestartClock;
  /** The clock of the heartbeat check. Only tests change it. */
  heartbeatClock?: HeartbeatClock;
  log?: (message: string) => void;
}

/** The time and the timer that the relay and watcher restarts use. */
export interface RestartClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): void;
}

/** The time and the interval timer that the heartbeat check uses. */
export interface HeartbeatClock {
  now(): number;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * The waits before the relay or the watcher starts again after an exit in a
 * row (#801): 0.5, 1, 2, and 5 s, then 5 s for each later exit. An incusd
 * restart ends each `incus exec`, and a short first wait gets the relay back
 * soon after Incus is back.
 */
export const RESTART_BACKOFF_MS = [500, 1000, 2000, 5000];
/** A relay or watcher that ran this long starts again after the first wait. */
export const RESTART_RESET_MS = 30_000;

/** An open `terminal` channel, and its PTY once the check passes. */
interface TerminalChannel {
  huskId: string;
  channel: StreamChannel;
  /** The open's size, then the size of each `terminal.resize`. */
  size: TerminalSize;
  pty?: HuskTerminal;
}

/** The answer type of each request type that `ask()` sends. */
interface Answers {
  "token.request": TokenAnswer;
  "env.request": EnvAnswer;
  "husk.mcp": McpAnswer;
  "husk.wake": WakeAnswer;
}

/** A `token.request`, `env.request`, `husk.mcp`, or `husk.wake` that waits for its answer. */
interface PendingRequest {
  type: keyof Answers;
  /** The control frame, sent again after each `register.accepted`. */
  frame: string;
  resolve: (answer: Answers[keyof Answers]) => void;
}

/**
 * Runs one host's husks for the control plane. It keeps each husk's state,
 * runs each job ID at most once, relays token requests from inside husks,
 * and serves stream channels. `connect` serves one connection; the caller
 * reconnects when it drops (see connection.ts).
 */
export class HostAgent {
  private readonly husks = new Map<string, HuskState>();
  private readonly driver: HuskDriver & TemplateDriver;
  private readonly store: JobStore;
  private readonly log: (message: string) => void;
  private transport?: Transport;
  private accepted = false;
  private registerReply?: (reply: RegisterReply) => void;
  private channels = new Map<number, StreamChannel>();
  private usedChannelIds = new Set<number>();
  /** The husk of each open channel. */
  private readonly channelHusks = new WeakMap<StreamChannel, string>();
  private readonly terminals = new Map<number, TerminalChannel>();
  /**
   * Husks in a pause, stop, or delete job, with the close reason of the job.
   * A channel open for one of them closes at once with that reason.
   */
  private readonly closingHusks = new Map<string, string>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private nextRequestId = 1;
  private readonly relays = new Map<string, HuskProcess>();
  /** The exits in a row of each husk's relay and watcher, for restartDelay. */
  private readonly relayRestarts = new Map<string, number>();
  private readonly watcherRestarts = new Map<string, number>();
  private readonly clock: RestartClock;
  private readonly heartbeatClock: HeartbeatClock;
  /**
   * The turn that runs in each husk (#592), from the `agent-events` channel:
   * set by the `turn.start` that the control plane sends, or by the turn in
   * its `turn.resume`, and cleared by that turn's `turn.ended` from the
   * runner. `husk.mcp` carries it, and a husk with none gets
   * `no-active-turn` at once.
   */
  private readonly runningTurns = new Map<string, string>();
  /** `hd-services watch` in each running husk. */
  private readonly watchers = new Map<string, HuskProcess>();
  /** The latest services report of each husk, and when it was last sent. */
  private readonly services = new Map<
    string,
    {
      report: ServicesReport;
      sentAt: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * How many lifecycle jobs each husk took its lock for. A drift read
   * changes no husk whose count changed while it read the Incus list.
   */
  private readonly lockCounts = new Map<string, number>();
  /** True while a drift read runs, so two reads never overlap. */
  private readingDrift = false;
  private heartbeat?: unknown;
  private capacityTimer?: ReturnType<typeof setInterval>;
  private lastFrameAt = 0;
  private lastCapacity?: string;
  private stopped = false;
  /** Husks in a wake that holds an awake slot, before they are running. */
  private readonly waking = new Set<string>();
  /** True while a template build runs or waits for its room. */
  private building = false;
  /** Called when an awake slot may be free. */
  private roomWaiters: (() => void)[] = [];

  constructor(private readonly options: HostAgentOptions) {
    this.driver = options.driver;
    this.store = options.store ?? new JobStore();
    this.log = options.log ?? ((message) => console.error(message));
    this.clock = options.restartClock ?? {
      now: () => Date.now(),
      setTimeout: (callback, ms) => {
        setTimeout(callback, ms);
      },
    };
    this.heartbeatClock = options.heartbeatClock ?? {
      now: () => Date.now(),
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: (handle) =>
        clearInterval(handle as ReturnType<typeof setInterval>),
    };
  }

  /**
   * Reads the host's husks and starts the token relay and the services
   * watcher in each running one.
   */
  async init(): Promise<void> {
    for (const { huskId, state } of await this.driver.list()) {
      this.husks.set(huskId, state);
      if (state === "running") {
        this.startRelay(huskId);
        this.startWatcher(huskId);
      }
    }
  }

  huskState(huskId: string): HuskState | undefined {
    return this.husks.get(huskId);
  }

  get connected(): boolean {
    return this.transport !== undefined && !this.transport.closed;
  }

  /**
   * Registers on a new connection and resolves with the control plane's
   * answer. It never resolves if the connection drops first.
   */
  connect(transport: Transport): Promise<RegisterReply> {
    if (this.transport && this.transport !== transport) this.transport.close();
    this.transport = transport;
    this.accepted = false;
    this.channels = new Map();
    this.usedChannelIds = new Set();
    transport.onFrame = (frame) => this.receive(transport, frame);
    transport.onClose = () => this.dropped(transport);
    const reply = new Promise<RegisterReply>((resolve) => {
      this.registerReply = resolve;
    });
    this.send({
      type: "register",
      hostId: this.options.hostId,
      hostAgentVersion: this.options.hostAgentVersion,
      protocolVersion: PROTOCOL_VERSION,
      instanceKind: this.options.instanceKind ?? "vm",
      husks: [...this.husks].map(([huskId, state]) => ({ huskId, state })),
    });
    return reply;
  }

  /** Closes the connection and stops every relay. Husks keep running. */
  stop(): void {
    this.stopped = true;
    this.transport?.close();
    for (const huskId of [...this.relays.keys()]) this.stopRelay(huskId);
    for (const huskId of [...this.watchers.keys()]) this.stopWatcher(huskId);
    for (const entry of this.services.values()) clearTimeout(entry.timer);
    for (const [requestId, pending] of this.pendingRequests) {
      this.pendingRequests.delete(requestId);
      pending.resolve(unavailable("The host agent is stopping."));
    }
  }

  // Connection

  private send(message: HostMessage): void {
    this.sendFrame(this.transport, encodeControl(message));
  }

  private sendFrame(transport: Transport | undefined, frame: Frame): void {
    if (transport && transport === this.transport && !transport.closed) {
      transport.send(frame);
    }
  }

  private dropped(transport: Transport): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.accepted = false;
    this.heartbeatClock.clearInterval(this.heartbeat);
    clearInterval(this.capacityTimer);
    const channels = [...this.channels.values()];
    this.channels = new Map();
    for (const channel of channels) channel.ended("connection dropped");
  }

  private receive(transport: Transport, frame: Frame): void {
    if (transport !== this.transport) return;
    this.lastFrameAt = this.heartbeatClock.now();
    try {
      if (frame instanceof Uint8Array) {
        const { channelId, payload } = decodeStreamFrame(frame);
        this.channels.get(channelId)?.receive(payload);
        return;
      }
      this.handle(decodeControlPlaneMessage(frame));
    } catch (error) {
      this.log(
        `dropped a frame from the control plane: ${errorMessage(error)}`,
      );
    }
  }

  private handle(message: ControlPlaneMessage): void {
    switch (message.type) {
      case "register.accepted":
        this.accepted = true;
        this.startHeartbeat(message.heartbeatIntervalMs);
        this.startCapacityTimer();
        // Read the Incus states again after each reconnect, before the
        // first capacity report (#1038).
        void this.readDrift().then(() => this.sendCapacity(true));
        for (const [jobId, result] of this.store.unacked()) {
          this.sendResult(jobId, result);
        }
        for (const pending of this.pendingRequests.values()) {
          this.sendFrame(this.transport, pending.frame);
        }
        // The control plane keeps services reports only in memory.
        for (const huskId of this.services.keys()) this.sendServices(huskId);
        this.registerReply?.(message);
        return;
      case "register.rejected":
        this.log(
          `the control plane refused this host agent: ${message.message}`,
        );
        this.registerReply?.(message);
        return;
      case "job":
        this.onJob(message);
        return;
      case "job.ack":
        this.store.ack(message.jobId);
        return;
      case "stream.open":
        this.openStream(message);
        return;
      case "stream.close": {
        const channel = this.channels.get(message.channelId);
        this.channels.delete(message.channelId);
        channel?.ended(message.reason);
        return;
      }
      case "stream.credit":
        this.channels.get(message.channelId)?.granted(message.bytes);
        return;
      case "token.response":
        this.answered("token.request", message.requestId, message.response);
        return;
      case "env.response": {
        const { type: _, requestId, ...answer } = message;
        this.answered("env.request", requestId, answer);
        return;
      }
      case "husk.mcp.result":
        // A late answer, after the timeout, finds no pending call.
        this.answered("husk.mcp", message.requestId, message.response);
        return;
      case "husk.wake.result":
        // A late answer, after the timeout, finds no pending wake.
        this.answered("husk.wake", message.requestId, message.response);
        return;
      case "templates.prune":
        // Under the build lock, so a build of a project that was deleted
        // while it ran saves its template first, and this prune deletes it.
        void this.withLock(BUILD_LOCK, async () => {
          const deleted = await pruneTemplates(
            this.driver,
            message.deletedProjectIds,
            (line) => this.log(`templates.prune: ${line}`),
          );
          if (deleted > 0) void this.sendCapacity();
        });
        return;
      case "terminal.resize": {
        const terminal = this.terminals.get(message.channelId);
        if (!terminal) return;
        terminal.size = { cols: message.cols, rows: message.rows };
        terminal.pty?.resize(message.cols, message.rows);
        return;
      }
      case "heartbeat":
        return;
    }
  }

  /** Sends a heartbeat every interval, and drops a connection silent for three. */
  private startHeartbeat(intervalMs: number): void {
    this.heartbeatClock.clearInterval(this.heartbeat);
    const transport = this.transport;
    this.lastFrameAt = this.heartbeatClock.now();
    this.heartbeat = this.heartbeatClock.setInterval(() => {
      if (!transport || transport !== this.transport) return;
      if (this.heartbeatClock.now() - this.lastFrameAt > 3 * intervalMs) {
        this.log("the control plane missed three heartbeats; reconnecting");
        transport.close();
        return;
      }
      this.send({ type: "heartbeat", sentAt: new Date().toISOString() });
    }, intervalMs);
  }

  /**
   * Reads the capacity each period and sends it if it changed, so a change
   * of the Incus project limits with no husk event still starts the turns
   * that wait for room (#593).
   */
  private startCapacityTimer(): void {
    clearInterval(this.capacityTimer);
    const transport = this.transport;
    this.capacityTimer = setInterval(() => {
      if (!transport || transport !== this.transport) return;
      void this.readDrift().then(() => this.sendCapacity());
    }, this.options.capacityIntervalMs ?? CAPACITY_INTERVAL_MS);
  }

  /**
   * Reads the Incus states and, for each husk whose VM state differs from
   * the host agent's state, sets the Incus state and sends `husk.state`
   * (#1038). An `incusd` restart can start a frozen VM again, and the host
   * agent sees no job for it.
   *
   * It changes only a husk that is `running`, `paused`, or `stopped` in both,
   * that had no lifecycle job (no lock) when the read started, and that took
   * no lock while the list was read. A VM that the host agent does not know, or that is gone,
   * is not changed: the server reconcile handles it (#1029). If the list
   * cannot be read, such as when Incus lost its connection, nothing changes.
   */
  private async readDrift(): Promise<void> {
    if (this.readingDrift || this.stopped) return;
    this.readingDrift = true;
    try {
      const before = new Map(this.lockCounts);
      // A job that holds the lock now can end during the read, with no new
      // lock, so the list can be older than its result.
      const lockedBefore = new Set(this.locks.keys());
      let listed: { huskId: string; state: HuskState }[];
      try {
        listed = await this.driver.list();
      } catch (error) {
        this.log(`cannot read the husk states: ${errorMessage(error)}`);
        return;
      }
      let changed = false;
      for (const { huskId, state } of listed) {
        const old = this.husks.get(huskId);
        if (old === undefined || old === state) continue;
        if (!DRIFT_STATES.has(old) || !DRIFT_STATES.has(state)) continue;
        if (lockedBefore.has(huskId) || this.locks.has(huskId)) continue;
        if (this.lockCounts.get(huskId) !== before.get(huskId)) continue;
        this.log(
          `husk ${huskId} is ${state} in Incus but was ${old} in the host agent; it is ${state} now`,
        );
        if (state === "running") {
          this.startRelay(huskId);
          this.startWatcher(huskId);
        } else if (state === "stopped") {
          this.stopRelay(huskId);
          this.stopWatcher(huskId);
          // A stopped husk runs no services, so its old report is wrong.
          this.forgetServices(huskId);
        }
        this.setState(huskId, state);
        changed = true;
      }
      if (changed) this.roomChanged();
    } finally {
      this.readingDrift = false;
    }
  }

  private async sendCapacity(force = false): Promise<void> {
    try {
      const capacity = await this.driver.capacity();
      const json = JSON.stringify(capacity);
      if (!force && json === this.lastCapacity) return;
      this.lastCapacity = json;
      this.send({ type: "capacity", capacity });
    } catch (error) {
      this.log(`cannot read capacity: ${errorMessage(error)}`);
    }
  }

  // Jobs

  private onJob({ jobId, job }: JobMessage): void {
    const result = this.store.result(jobId);
    if (result) {
      this.sendResult(jobId, result);
      return;
    }
    // A job ID without a result is still running; its result comes when it ends.
    if (this.store.has(jobId)) return;
    this.store.start(jobId);
    void this.run(jobId, job).then((result) => {
      this.store.finish(jobId, result);
      this.sendResult(jobId, result);
    });
  }

  private sendResult(jobId: string, result: JobResult): void {
    this.send({ type: "job.result", jobId, result });
  }

  private async run(jobId: string, job: Job): Promise<JobResult> {
    try {
      return { ok: true, output: await this.runJob(jobId, job) };
    } catch (error) {
      if (!(error instanceof JobFailure)) {
        return {
          ok: false,
          error: { code: "internal", message: errorMessage(error) },
        };
      }
      const { code, reason } = error;
      return {
        ok: false,
        error: {
          code,
          message: errorMessage(error),
          ...(reason && { reason }),
        },
      };
    }
  }

  /**
   * A container host refuses a `build-template` or `spawn` of a project
   * with nested Incus (#809 part 2, #56 D4): its containers do not allow
   * nesting, so the Incus install in the build would fail late. The
   * scheduler places such a project only on a VM host; this is the second
   * guard. It throws before the copy, so no instance is made.
   */
  private refuseNestedIncus(job: Extract<Job, { project: unknown }>): void {
    if (!job.project.nestedIncus) return;
    if ((this.options.instanceKind ?? "vm") !== "container") return;
    throw new JobFailure(
      "internal",
      nestedIncusMessage(job.project.repo ?? job.project.id),
    );
  }

  private runJob(jobId: string, job: Job): Promise<JobOutput> {
    if (job.kind === "build-template") {
      // The control plane sends no build for a project with no repo
      // (#1032). This is the second guard, before the build VM is made.
      if (job.project.repo === null) {
        throw new JobFailure("internal", noRepoMessage(job.project.id));
      }
      this.refuseNestedIncus(job);
      // One build at a time on this host; the others wait here.
      return this.withLock(BUILD_LOCK, async () => {
        this.building = true;
        await this.buildRoom(jobId);
        const template = await buildProjectTemplate(this.driver, {
          jobId,
          job,
          // The build job's ID goes in huskId (#81 decision 10). The token
          // goes to the clone on stdin only.
          cloneToken: async () => {
            const answer = await this.requestToken(jobId, {
              kind: "github",
              repo: requireRepo(job.project).repo,
              permission: "read",
            });
            if (!answer.ok) {
              throw new Error(
                `no token to clone ${job.project.repo}: ${answer.error.message}`,
              );
            }
            return answer.token;
          },
          // The same rule for the project's secrets (#80 D8).
          secrets: async () => (await this.huskEnv(jobId)).entries,
          log: (message) => this.log(`build ${jobId}: ${message}`),
        }).finally(() => {
          this.building = false;
          this.roomChanged();
        });
        return { kind: "build-template", template };
      });
    }
    const { huskId } = job;
    switch (job.kind) {
      case "spawn":
        return this.withLock(huskId, () => this.spawn(job));
      case "pause":
        return this.withLock(huskId, async () => {
          this.expectState(huskId, ["running"]);
          return this.closingChannels(huskId, HUSK_PAUSED_REASON, async () => {
            // Give the guest's file cache back to the host first (#156). A
            // failure only means the paused husk holds more memory.
            await this.driver.reclaim(huskId).catch((error) => {
              this.log(
                `could not reclaim the memory of husk ${huskId} before the pause, so it pauses with its cache: ${errorMessage(error)}`,
              );
            });
            await this.driver.pause(huskId);
            this.setState(huskId, "paused");
            this.roomChanged();
            return { kind: "pause", huskId };
          });
        });
      case "wake":
        return this.withLock<JobOutput>(huskId, async () => {
          this.expectState(huskId, ["paused", "stopped", "running"]);
          // A husk that runs already had its wake cut short, such as by a
          // host agent restart, so its env file can be old. Do not start
          // the VM again, but write the file again.
          const running = this.husks.get(huskId) === "running";
          if (!running) {
            this.checkAwakeRoom();
            this.waking.add(huskId);
          }
          // A paused husk's services keep running; a stopped one's start again.
          const wasStopped = this.husks.get(huskId) === "stopped";
          // Get the secrets before the VM runs: if this fails, the husk
          // stays paused or stopped.
          const env = running ? undefined : await this.huskEnv(huskId);
          try {
            if (!running) await this.driver.wake(huskId);
          } catch (error) {
            // Incus refused the stopped husk's size: the VM did not start,
            // so it stays stopped and shrunk, and holds no env file to drop.
            if (error instanceof JobFailure && error.code === "no-capacity") {
              throw error;
            }
            await this.wakeFailed(huskId, error);
          }
          try {
            await this.writeEnv(huskId, env ?? (await this.huskEnv(huskId)));
          } catch (error) {
            await this.wakeFailed(huskId, error);
          }
          this.startRelay(huskId);
          this.startWatcher(huskId);
          this.setState(huskId, "running");
          void this.sendCapacity();
          if (!running) await this.resume(huskId);
          if (wasStopped) await this.ensureServices(huskId);
          return { kind: "wake", huskId };
        }).finally(() => {
          // A husk that runs now counts by its state. A failed wake frees a
          // slot: the one it held, or the one of a running husk that failed.
          this.waking.delete(huskId);
          if (this.husks.get(huskId) !== "running") this.roomChanged(false);
        });
      case "stop":
        return this.withLock(huskId, async () => {
          this.expectState(huskId, ["running", "paused", "stopped"]);
          return this.closingChannels(huskId, HUSK_STOPPED_REASON, async () => {
            let backup: Backup | null = null;
            let answered = true;
            // A stop of a stopped husk only makes sure of the shrink.
            if (this.husks.get(huskId) !== "stopped") {
              if (this.husks.get(huskId) === "paused") {
                answered = await this.wakeForStop(huskId);
              }
              if (answered) {
                const written = await this.backupForStop(huskId);
                if (written !== false) {
                  backup = written;
                  // The guest answered, so its work is in the new backup,
                  // or it has no repo to back up.
                  removeBackup(this.unbackedFile(huskId));
                }
              }
              this.stopRelay(huskId);
              this.stopWatcher(huskId);
            }
            // A stopped husk runs no services, so its old report is wrong.
            this.forgetServices(huskId);
            await this.driver.stop(huskId).catch(async (error) => {
              if (answered) throw error;
              // `incus start` can unfreeze the VM before the wait for its
              // guest fails. Freeze it again, so it does not run while the
              // husk is paused (#1029).
              await this.driver.pause(huskId).catch((pauseError) => {
                this.log(
                  `could not pause husk ${huskId} again after its stop failed: ${errorMessage(pauseError)}`,
                );
              });
              throw error;
            });
            this.setState(huskId, "stopped");
            this.roomChanged();
            return { kind: "stop", huskId, backup };
          });
        });
      case "delete":
        return this.withLock(huskId, async () => {
          if (!this.husks.has(huskId) && !job.keepBackup) {
            // The husk is gone, such as after a lifecycle delete. A thread
            // delete still removes its kept backup.
            removeBackup(this.backupFile(huskId));
            removeBackup(this.unbackedFile(huskId));
            return { kind: "delete", huskId };
          }
          this.expectState(huskId);
          if (job.keepBackup && isUnbacked(this.unbackedFile(huskId))) {
            // The only `invalid-state` of a delete (#1052): the control
            // plane can then delete the husk without `keepBackup`, if no
            // turn ran on it.
            throw new JobFailure(
              "invalid-state",
              `husk ${huskId} stopped while its guest did not answer, so no backup has its work`,
            );
          }
          return this.closingChannels(
            huskId,
            HUSK_DELETED_CHANNEL_REASON,
            async () => {
              this.stopRelay(huskId);
              this.stopWatcher(huskId);
              this.forgetServices(huskId);
              await this.driver.remove(huskId);
              if (!job.keepBackup) removeBackup(this.backupFile(huskId));
              removeBackup(this.unbackedFile(huskId));
              this.setState(huskId, "deleted");
              this.husks.delete(huskId);
              this.roomChanged();
              return { kind: "delete", huskId };
            },
          );
        });
      case "exec":
        return (async () => {
          this.expectState(huskId, ["running"]);
          const output = await this.driver.exec(huskId, job.command, {
            user: "husk",
            cwd: job.cwd ?? REPO_DIR,
            env: job.env,
            timeoutMs: job.timeoutMs,
          });
          return { kind: "exec", huskId, ...output };
        })();
    }
  }

  private async spawn(
    job: Extract<Job, { kind: "spawn" }>,
  ): Promise<JobOutput> {
    const { huskId } = job;
    if (this.husks.has(huskId)) {
      throw new JobFailure("invalid-state", `husk ${huskId} already exists`);
    }
    this.refuseNestedIncus(job);
    const { project } = job;
    if (job.gpus > 0) {
      throw new JobFailure(
        "no-capacity",
        "This host agent cannot pass GPUs through to husks yet.",
      );
    }
    this.checkAwakeRoom();
    this.setState(huskId, "creating");
    let restored = false;
    let refused = false;
    try {
      await this.driver.spawn(huskId, job.template, job.size).catch((error) => {
        refused = error instanceof JobFailure && error.code === "no-capacity";
        throw error;
      });
      await installHuskFiles(this.driver, huskId, {
        hasRepo: project.repo !== null,
      });
      // A project with no repo (#1032) gets no clone token, no clone, and
      // no git author. /workspace/repo stays the empty directory of the base
      // VM, and the agent runner works there.
      let cloneToken: string | undefined;
      if (project.repo !== null) {
        const withRepo = requireRepo(project);
        // The clone token is thrown away after the clone and the restore;
        // later git commands get their own tokens through the credential
        // helper.
        const answer = await this.requestToken(huskId, {
          kind: "github",
          repo: withRepo.repo,
          permission: "read",
        });
        if (!answer.ok) {
          throw new Error(
            `no token to clone ${withRepo.repo}: ${answer.error.message}`,
          );
        }
        await cloneRepo(this.driver, huskId, withRepo, answer.token);
        // The commit author is the identity that the husk pushes as (#650).
        if (answer.kind !== "github") {
          throw new Error(`the answer for ${withRepo.repo} has no identity`);
        }
        await setGitIdentity(this.driver, huskId, answer.identity.login);
        cloneToken = answer.token;
      }
      if (job.restoreFrom) {
        // Only this step fails with restore-failed, so the control plane
        // can retry the restore (#132). The backup file stays.
        // Each restore logs one line, so a host's log can count them (#1008).
        const started = Date.now();
        const what = `restore of husk ${huskId} from husk ${job.restoreFrom}`;
        try {
          restored = await restoreBackup(
            this.driver,
            huskId,
            this.backupFile(job.restoreFrom),
            // The relay does not run yet, so a fetch in the restore needs
            // the clone's token. A husk with no repo has none.
            cloneToken,
          );
          this.log(
            `${what}: ok in ${Date.now() - started} ms${restored ? "" : " (no backup)"}`,
          );
        } catch (error) {
          this.log(
            `${what}: failed in ${Date.now() - started} ms: ${restoreLogReason(errorMessage(error), cloneToken)}`,
          );
          throw new JobFailure("restore-failed", errorMessage(error));
        }
      }
      await this.writeEnv(huskId, await this.huskEnv(huskId));
      this.startRelay(huskId);
    } catch (error) {
      if (refused) {
        // Incus refused the copy for the project quota, and the driver
        // removed a partial copy (#669). The husk was never made, so do not
        // report it failed: the control plane deletes the husk while it is
        // creating, evicts, and waits for room. Send a fresh capacity report
        // all the same, so its view of free disk is right.
        this.husks.delete(huskId);
        this.roomChanged(false);
        void this.sendCapacity(true);
        throw error;
      }
      // A spawn can fail after Incus made the VM, as when the guest does
      // not answer within the boot time limit. The VM then boots later and
      // runs with no husk that uses it (#1029). No turn ran in it, so
      // remove it. But a restore that ended removed its backup file, so
      // then the VM holds the only copy of the work: stop it and keep it.
      // The husk stays failed, so the control plane keeps the reason.
      if (restored) {
        await this.driver.stop(huskId).catch((stopError) => {
          this.log(
            `could not stop the VM of husk ${huskId} after its spawn failed: ${errorMessage(stopError)}`,
          );
        });
      } else {
        await this.driver.remove(huskId).catch((removeError) => {
          this.log(
            `could not remove the VM of husk ${huskId} after its spawn failed: ${errorMessage(removeError)}`,
          );
        });
      }
      this.setState(huskId, "failed", `spawn failed: ${errorMessage(error)}`);
      this.roomChanged(false);
      throw error;
    }
    this.setState(huskId, "running");
    this.startWatcher(huskId);
    void this.sendCapacity();
    await this.resume(huskId);
    await this.ensureServices(huskId);
    return { kind: "spawn", huskId, restored };
  }

  private backupFile(huskId: string): string {
    return backupFile(
      this.options.backupDir ?? stateBackupDir(DEFAULT_STATE_DIR),
      huskId,
    );
  }

  private unbackedFile(huskId: string): string {
    return unbackedFile(
      this.options.backupDir ?? stateBackupDir(DEFAULT_STATE_DIR),
      huskId,
    );
  }

  /**
   * Wakes a paused husk for its stop, and waits for the guest at most
   * `stopWakeTimeoutMs` (#1052). Returns false if the wake failed, such as
   * when the guest does not answer. Then the stop writes no backup: the VM
   * disk keeps the work, and the last backup file stays. The marker file
   * makes a later `delete` with `keepBackup` fail, so the VM is not removed
   * without a backup.
   */
  private async wakeForStop(huskId: string): Promise<boolean> {
    try {
      await this.driver.wake(huskId, {
        guestTimeoutMs:
          this.options.stopWakeTimeoutMs ?? DEFAULT_STOP_WAKE_TIMEOUT_MS,
      });
    } catch (error) {
      this.log(
        `husk ${huskId} stops with no backup, because its wake for the stop failed: ${errorMessage(error)}`,
      );
      markUnbacked(this.unbackedFile(huskId));
      return false;
    }
    this.setState(huskId, "running");
    return true;
  }

  /**
   * Writes the backup of a running husk for its stop. If the backup fails,
   * one probe `true` tells if the guest answers, with a limit of
   * `stopProbeTimeoutMs` (#1057). If the guest answers, the backup failed
   * for another reason, such as the size limit, so the error goes to the
   * job, and the VM keeps running. If the guest does not answer, this
   * returns false: the stop then force-stops the VM with no new backup,
   * as for a paused husk whose wake failed (#1052). The marker file is
   * written, and the last backup file stays. An `IncusLostError` from the
   * backup or the probe goes to the job, because it is a fault of the host.
   */
  private async backupForStop(huskId: string): Promise<Backup | null | false> {
    try {
      return await writeBackup(
        this.driver,
        huskId,
        this.backupFile(huskId),
        this.options.backupLimitBytes ?? DEFAULT_BACKUP_LIMIT_BYTES,
      );
    } catch (error) {
      // A lost Incus connection is a fault of the host, not of the guest.
      if (error instanceof IncusLostError) throw error;
      if (await this.guestAnswers(huskId)) throw error;
      this.log(
        `husk ${huskId} stops with no backup, because its guest does not answer after its backup failed: ${errorMessage(error)}`,
      );
      markUnbacked(this.unbackedFile(huskId));
      return false;
    }
  }

  /** True if `true` runs in the guest of the husk inside `stopProbeTimeoutMs` (#1057). */
  private async guestAnswers(huskId: string): Promise<boolean> {
    try {
      const output = await this.driver.exec(huskId, ["true"], {
        user: "root",
        timeoutMs:
          this.options.stopProbeTimeoutMs ?? DEFAULT_STOP_PROBE_TIMEOUT_MS,
      });
      return output.exitCode === 0;
    } catch (error) {
      // A lost Incus connection tells nothing about the guest, so the job
      // fails with it, and the VM keeps running.
      if (error instanceof IncusLostError) throw error;
      return false;
    }
  }

  /**
   * Runs `.agents/resume` in a running husk. A resume script that fails to
   * start does not fail the job: the husk runs, and the log says why.
   */
  private async resume(huskId: string): Promise<void> {
    try {
      await runResume(this.driver, huskId);
    } catch (error) {
      this.log(`.agents/resume in husk ${huskId}: ${errorMessage(error)}`);
    }
  }

  /**
   * Runs `hd-services ensure --boot` as husk, after a spawn or a start from
   * `stopped` (#79). It starts the services of `.amp/services.yaml`, except
   * ones that `hd-services stop` stopped. A failure is logged and does not
   * fail the job: the services report shows it.
   */
  private async ensureServices(huskId: string): Promise<void> {
    try {
      const output = await this.driver.exec(
        huskId,
        ["node", HUSK_FILES.hdServices, "ensure", "--boot", "--json"],
        { user: "husk", cwd: REPO_DIR, timeoutMs: SERVICES_ENSURE_TIMEOUT_MS },
      );
      const report = output.stdout.trim().split("\n").at(-1) ?? "";
      if (report) this.takeServicesReport(huskId, report);
      if (output.exitCode !== 0) {
        this.log(
          `hd-services ensure in husk ${huskId} failed: ${tailText(output.stderr, LOG_TAIL_CHARS) || `exit code ${output.exitCode}`}`,
        );
      }
    } catch (error) {
      this.log(`hd-services ensure in husk ${huskId}: ${errorMessage(error)}`);
    }
  }

  /**
   * Marks a husk whose wake failed as failed, after it closes the husk's
   * channels and drops the old env file. A wake of a husk that runs already
   * can fail with channels open, and the VM can then be paused or stopped.
   */
  private wakeFailed(huskId: string, error: unknown): Promise<never> {
    return this.closingChannels(
      huskId,
      HUSK_WAKE_FAILED_CHANNEL_REASON,
      async () => {
        const outcome = await this.dropOldEnv(huskId);
        this.setState(
          huskId,
          "failed",
          `wake failed: ${errorMessage(error)}; ${outcome}`,
        );
        throw error;
      },
    );
  }

  /**
   * After a failed wake, the VM can run with its old env file, which can
   * still hold a removed secret. Remove the file as root; if that fails,
   * pause the VM, and if that fails too, stop it, so it does not run with
   * the old file. Returns what it did, for the husk's state reason.
   */
  private async dropOldEnv(huskId: string): Promise<string> {
    try {
      const output = await this.driver.exec(
        huskId,
        ["rm", "-f", "--", HUSK_ENV_PATH],
        { user: "root", timeoutMs: ENV_FILE_TIMEOUT_MS },
      );
      if (output.exitCode === 0) return `removed the old ${HUSK_ENV_PATH}`;
      this.log(
        `removing ${HUSK_ENV_PATH} in husk ${huskId} failed: exit code ${output.exitCode}`,
      );
    } catch (error) {
      this.log(
        `removing ${HUSK_ENV_PATH} in husk ${huskId} failed: ${errorMessage(error)}`,
      );
    }
    try {
      await this.driver.pause(huskId);
      return `could not remove the old ${HUSK_ENV_PATH}, so paused the VM`;
    } catch (error) {
      this.log(
        `pausing husk ${huskId} after a failed wake failed: ${errorMessage(error)}`,
      );
    }
    try {
      await this.driver.stop(huskId);
      return `could not remove the old ${HUSK_ENV_PATH} or pause the VM, so stopped the VM`;
    } catch (error) {
      this.log(
        `stopping husk ${huskId} after a failed wake failed: ${errorMessage(error)}`,
      );
    }
    return `could not remove the old ${HUSK_ENV_PATH}, pause the VM, or stop the VM, so the VM can run with the old file`;
  }

  /** How many husks are awake or on the way: running, creating, or waking. */
  private awakeCount(): number {
    const awake = new Set(this.waking);
    for (const [huskId, state] of this.husks) {
      if (state === "running" || state === "creating") awake.add(huskId);
    }
    return awake.size;
  }

  /**
   * Throws `no-capacity` if one more awake husk does not fit the planned
   * running count (#408): the count, and one more while no template build
   * runs or waits.
   */
  private checkAwakeRoom(): void {
    const limit = this.options.runningHusks;
    if (limit === undefined) return;
    const allowed = limit + (this.building ? 0 : 1);
    if (this.awakeCount() >= allowed) {
      throw new JobFailure(
        "no-capacity",
        `${AWAKE_LIMIT_MESSAGE} (${allowed}${this.building ? " while a template build runs" : ""}). Another husk must pause first.`,
        "awake-limit",
      );
    }
  }

  /**
   * Waits until no more husks are awake than the planned running count, so
   * the build gets the room that the plan keeps for it. `building` is true
   * already, so no husk takes that room in the meantime.
   */
  private async buildRoom(jobId: string): Promise<void> {
    const limit = this.options.runningHusks;
    if (limit === undefined || this.awakeCount() <= limit) return;
    this.log(`build ${jobId} waits until at most ${limit} husks are awake`);
    while (this.awakeCount() > limit) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
  }

  /**
   * An awake slot or the build room may be free: wake the waiting build,
   * and send the capacity. With a running count and `freed`, the report
   * goes also if the numbers did not change, because a pause frees room
   * that they do not show. A failed wake or spawn frees no room that was
   * free before it, so it passes false.
   */
  private roomChanged(freed = true): void {
    const waiters = this.roomWaiters;
    this.roomWaiters = [];
    for (const resolve of waiters) resolve();
    void this.sendCapacity(freed && this.options.runningHusks !== undefined);
  }

  /** Throws unless the husk exists and, when `states` is given, is in one of them. */
  private expectState(huskId: string, states?: HuskState[]): void {
    const state = this.husks.get(huskId);
    if (!state) throw new JobFailure("husk-not-found", `no husk ${huskId}`);
    if (states && !states.includes(state)) {
      throw new JobFailure("invalid-state", `husk ${huskId} is ${state}`);
    }
  }

  private setState(huskId: string, state: HuskState, reason?: string): void {
    this.husks.set(huskId, state);
    this.send({
      type: "husk.state",
      huskId,
      state,
      ...(reason ? { reason } : {}),
      at: new Date().toISOString(),
    });
  }

  /** Runs lifecycle jobs for one husk one after another. */
  private withLock<T>(huskId: string, fn: () => Promise<T>): Promise<T> {
    this.lockCounts.set(huskId, (this.lockCounts.get(huskId) ?? 0) + 1);
    const previous = this.locks.get(huskId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.locks.set(huskId, next);
    const cleanup = () => {
      if (this.locks.get(huskId) === next) this.locks.delete(huskId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  // Token relay

  /**
   * Asks the control plane for a token for `huskId`. A request made while the
   * connection is down is sent once it is back, until `tokenTimeoutMs`.
   */
  private requestToken(
    huskId: string,
    request: TokenAsk,
  ): Promise<TokenAnswer> {
    return this.ask((requestId) => ({
      type: "token.request",
      requestId,
      huskId,
      request,
    }));
  }

  /**
   * Gets the entries for a husk's env file with `env.request`, without
   * reserved names, and its portal URL pattern and thread ID. It throws if
   * the control plane refuses or does not answer, or if the pattern is not
   * valid. The error has the control plane's message, which never contains a
   * value.
   */
  private async huskEnv(huskId: string): Promise<HuskEnv> {
    const answer = await this.ask((requestId) => ({
      type: "env.request",
      requestId,
      huskId,
    }));
    if (!answer.ok) {
      throw new Error(`cannot get the husk's secrets: ${answer.error.message}`);
    }
    // The control plane never sends reserved names; skip them again here.
    const skipped = answer.entries.filter((e) => isReservedEnvName(e.name));
    if (skipped.length > 0) {
      this.log(
        `skipped reserved names for husk ${huskId}: ${skipped.map((e) => e.name).join(", ")}`,
      );
    }
    // The frame was checked already; check the pattern again before a
    // root-owned file in the husk holds it.
    if (
      answer.portalUrl !== null &&
      !PortalUrlPatternSchema.safeParse(answer.portalUrl).success
    ) {
      throw new Error(
        `the control plane sent a portal URL pattern that is not valid for husk ${huskId}`,
      );
    }
    return {
      entries: answer.entries.filter((e) => !isReservedEnvName(e.name)),
      portalUrl: answer.portalUrl,
      threadId: answer.threadId,
    };
  }

  /**
   * Writes the husk's env file, then its portal URL pattern and thread ID
   * files (#162), before `hd-services ensure` reads them.
   */
  private async writeEnv(huskId: string, env: HuskEnv): Promise<void> {
    await writeEnvFile(this.driver, huskId, env.entries);
    await writeHuskIdentity(this.driver, huskId, env);
  }

  /**
   * Sends a request now, or once the connection is back, until
   * `tokenTimeoutMs`. The answer has the type that `Answers` gives for the
   * request's type.
   */
  private ask<M extends TokenRequest | EnvRequest>(
    message: (requestId: string) => M,
  ): Promise<Answers[M["type"]]> {
    const requestId = this.newRequestId();
    const built = message(requestId);
    return this.pend<M["type"]>(
      requestId,
      built.type,
      encodeControl(built),
      this.options.tokenTimeoutMs ?? 30_000,
    );
  }

  private newRequestId(): string {
    return `request-${this.nextRequestId++}`;
  }

  /**
   * Sends a control frame now, or once the connection is back, until
   * `timeoutMs`, and resolves with the answer of type `type`, or with
   * `unavailable` after the timeout.
   */
  private pend<T extends keyof Answers>(
    requestId: string,
    type: T,
    frame: string,
    timeoutMs: number,
  ): Promise<Answers[T]> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        resolve(unavailable("The control plane did not answer in time."));
      }, timeoutMs);
      const pending: PendingRequest = {
        type,
        frame,
        resolve: (answer) => {
          clearTimeout(timer);
          // `answered()` resolves only a request of the answered type, so
          // the answer is of this request's type.
          resolve(answer as Answers[T]);
        },
      };
      this.pendingRequests.set(requestId, pending);
      if (this.accepted) this.sendFrame(this.transport, frame);
    });
  }

  /**
   * Sends one JSON-RPC message of the husk as `husk.mcp` during turn
   * `turnId`, which came from `turnIdFrom`, and resolves with the answer, or with `unavailable` after
   * `mcpTimeoutMs`. `call` is the checked relay body as `relayMcpCall` gives
   * it: `server` goes on `husk.mcp` when the body has one, and `message` is
   * the JSON text of the JSON-RPC message without `server`.
   */
  private requestMcp(
    huskId: string,
    turnId: string,
    turnIdFrom: TurnIdFrom,
    call: RelayMcpCall,
  ): Promise<McpAnswer> {
    const requestId = this.newRequestId();
    const head: Omit<HuskMcp, "message"> = {
      type: "husk.mcp",
      requestId,
      huskId,
      turnId,
      turnIdFrom,
      ...(call.server === undefined ? {} : { server: call.server }),
    };
    // `call.message` is one JSON object, so it is a valid JSON value in its place.
    const frame = `${JSON.stringify(head).slice(0, -1)},"message":${call.message}}`;
    return this.pend(
      requestId,
      "husk.mcp",
      frame,
      this.options.mcpTimeoutMs ?? MCP_TIMEOUT_MS,
    );
  }

  /** Resolves the pending request with this ID if it is of the answered type. */
  private answered<T extends keyof Answers>(
    type: T,
    requestId: string,
    answer: Answers[T],
  ): void {
    const pending = this.pendingRequests.get(requestId);
    if (pending?.type !== type) return;
    this.pendingRequests.delete(requestId);
    pending.resolve(answer);
  }

  /** Runs the relay bridge in a husk and answers its requests, as that husk. */
  private startRelay(huskId: string): void {
    if (this.stopped || this.relays.has(huskId)) return;
    // It runs as root so it can create its socket whoever owns the socket
    // directory, then hands the socket to the husk user.
    const relay = this.driver.open(
      huskId,
      [
        "node",
        HUSK_FILES.relayBridge,
        this.options.relaySocket ?? RELAY_SOCKET,
        "husk",
      ],
      "root",
    );
    this.relays.set(huskId, relay);
    void this.serveRelay(huskId, relay);
    this.restartOnExit(huskId, relay, {
      name: "the token relay",
      processes: this.relays,
      tries: this.relayRestarts,
      start: () => this.startRelay(huskId),
    });
  }

  /**
   * When `child` exits by itself, forgets it in `processes` and calls
   * `start` after restartDelay, if the husk still runs (#801). A stop or a
   * delete removes the process from `processes` first, so it does not start
   * again.
   */
  private restartOnExit(
    huskId: string,
    child: HuskProcess,
    restart: {
      name: string;
      processes: Map<string, HuskProcess>;
      tries: Map<string, number>;
      start: () => void;
    },
  ): void {
    const startedAt = this.clock.now();
    void child.exited.then((code) => {
      if (restart.processes.get(huskId) !== child) return;
      restart.processes.delete(huskId);
      const delay = this.restartDelay(restart.tries, huskId, startedAt);
      this.log(
        `${restart.name} in husk ${huskId} exited with code ${code}; it starts again in ${delay} ms`,
      );
      this.clock.setTimeout(() => {
        if (this.husks.get(huskId) === "running") restart.start();
      }, delay);
    });
  }

  /**
   * How long to wait before the relay or the watcher of `huskId` starts
   * again (#801): RESTART_BACKOFF_MS, one step more for each exit in a row,
   * and from the first step again if the process ran RESTART_RESET_MS or
   * more. `tries` keeps the count of exits in a row for each husk.
   */
  private restartDelay(
    tries: Map<string, number>,
    huskId: string,
    startedAt: number,
  ): number {
    const ran = this.clock.now() - startedAt;
    const done = ran >= RESTART_RESET_MS ? 0 : (tries.get(huskId) ?? 0);
    tries.set(huskId, done + 1);
    return (
      RESTART_BACKOFF_MS[Math.min(done, RESTART_BACKOFF_MS.length - 1)] ?? 0
    );
  }

  private stopRelay(huskId: string): void {
    const relay = this.relays.get(huskId);
    this.relays.delete(huskId);
    this.relayRestarts.delete(huskId);
    // A stop or a delete ends the husk's turn; its runner reports the end
    // only after the next start.
    this.runningTurns.delete(huskId);
    relay?.kill();
  }

  // Services (#79)

  /**
   * Runs `hd-services watch` as husk in a running husk, and starts it again
   * after it exits, with the backoff of the relay (#801). Each line it prints is a report.
   */
  private startWatcher(huskId: string): void {
    if (this.stopped || this.watchers.has(huskId)) return;
    const watcher = this.driver.open(
      huskId,
      ["node", HUSK_FILES.hdServices, "watch"],
      "husk",
    );
    this.watchers.set(huskId, watcher);
    void this.readWatcher(huskId, watcher);
    this.restartOnExit(huskId, watcher, {
      name: "hd-services watch",
      processes: this.watchers,
      tries: this.watcherRestarts,
      start: () => this.startWatcher(huskId),
    });
  }

  private stopWatcher(huskId: string): void {
    const watcher = this.watchers.get(huskId);
    this.watchers.delete(huskId);
    this.watcherRestarts.delete(huskId);
    watcher?.kill();
  }

  /**
   * Reads the watcher's lines. A husk is untrusted, so a line over
   * SERVICES_LINE_MAX_BYTES is dropped without being kept in memory.
   */
  private async readWatcher(
    huskId: string,
    watcher: HuskProcess,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = "";
    let skipping = false;
    try {
      for await (const chunk of watcher.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        for (;;) {
          const end = buffered.indexOf("\n");
          if (end < 0) break;
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          if (skipping) skipping = false;
          else if (line) this.takeServicesReport(huskId, line);
        }
        if (Buffer.byteLength(buffered) > SERVICES_LINE_MAX_BYTES) {
          if (!skipping) {
            this.logLongReport(huskId);
          }
          skipping = true;
          buffered = "";
        }
      }
    } catch (error) {
      this.log(
        `reading hd-services watch in husk ${huskId}: ${errorMessage(error)}`,
      );
    }
  }

  private logLongReport(huskId: string): void {
    this.log(
      `dropped a services report over ${SERVICES_LINE_MAX_BYTES} bytes from husk ${huskId}`,
    );
  }

  /** Checks one report line, keeps it as the husk's latest, and sends it. */
  private takeServicesReport(huskId: string, line: string): void {
    if (Buffer.byteLength(line) > SERVICES_LINE_MAX_BYTES) {
      this.logLongReport(huskId);
      return;
    }
    let report: ServicesReport;
    try {
      const parsed = ServicesReportSchema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(parsed.error.message);
      report = parsed.data;
    } catch (error) {
      this.log(
        `dropped a bad services report from husk ${huskId}: ${tailText(errorMessage(error), LOG_TAIL_CHARS)}`,
      );
      return;
    }
    // A line that comes after a stop or a delete is old.
    if (this.husks.get(huskId) !== "running") return;
    const entry = this.services.get(huskId);
    if (entry) entry.report = report;
    else this.services.set(huskId, { report, sentAt: 0 });
    this.sendServices(huskId, true);
  }

  /** Drops a husk's report, so it is not sent again after a reconnect. */
  private forgetServices(huskId: string): void {
    clearTimeout(this.services.get(huskId)?.timer);
    this.services.delete(huskId);
  }

  /**
   * Sends the husk's latest report. With `throttle`, it sends at most one
   * per SERVICES_REPORT_INTERVAL_MS, and a later one waits for the interval.
   */
  private sendServices(huskId: string, throttle = false): void {
    const entry = this.services.get(huskId);
    if (!entry) return;
    const wait = entry.sentAt + SERVICES_REPORT_INTERVAL_MS - Date.now();
    if (throttle && wait > 0) {
      entry.timer ??= setTimeout(() => {
        entry.timer = undefined;
        this.sendServices(huskId);
      }, wait);
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (!this.accepted) return;
    entry.sentAt = Date.now();
    this.send({
      type: "husk.services",
      huskId,
      ...entry.report,
      at: new Date().toISOString(),
    });
  }

  private async serveRelay(huskId: string, relay: HuskProcess): Promise<void> {
    const lines = new LineDecoder();
    try {
      for await (const chunk of relay.stdout) {
        for (const line of lines.push(chunk)) {
          void this.answerRelay(huskId, relay, line);
        }
      }
    } catch (error) {
      this.log(
        `reading the token relay in husk ${huskId}: ${errorMessage(error)}`,
      );
    }
  }

  private async answerRelay(
    huskId: string,
    relay: HuskProcess,
    line: string,
  ): Promise<void> {
    let id: unknown;
    let status: number;
    let body: TokenAnswer | McpAnswer | WakeAnswer;
    try {
      const message = JSON.parse(line) as {
        id: unknown;
        request?: unknown;
        mcp?: unknown;
        wake?: unknown;
        turnIdHeader?: unknown;
      };
      id = message.id;
      // A bad header gets 400 and reaches nothing (#618).
      const header = relayTurnId(message.turnIdHeader);
      if (!header.ok) {
        await this.replyRelay(
          relay,
          id,
          RELAY_BAD_REQUEST_STATUS,
          unavailable(header.message),
        );
        return;
      }
      if (typeof message.mcp === "string") {
        ({ status, body } = await this.answerMcp(
          huskId,
          message.mcp,
          header.turnId,
        ));
        await this.replyRelay(relay, id, status, body);
        return;
      }
      if (typeof message.wake === "string") {
        // A wake needs no turn, so the turn ID header does not go on.
        ({ status, body } = await this.answerWake(huskId, message.wake));
        await this.replyRelay(relay, id, status, body);
        return;
      }
      // The relay body never names a turn; only the header does (#616).
      const request = RelayTokenRequestSchema.safeParse(message.request);
      if (!request.success) {
        status = RELAY_BAD_REQUEST_STATUS;
        body = unavailable(
          `The token request is not valid: ${request.error.message}`,
        );
      } else if (!this.accepted) {
        // Without a connection, answer at once; the helper can try again.
        status = 503;
        body = unavailable(
          "The host agent is not connected to the control plane.",
        );
      } else {
        // The husk never names itself: the relay runs in one husk, so the
        // host agent fills in its ID. With no header, the request names no
        // turn, as before #618.
        const ask: TokenAsk =
          header.turnId === null
            ? request.data
            : { ...request.data, turnId: header.turnId };
        body = await this.requestToken(huskId, ask);
        status = body.ok ? 200 : body.error.code === "unavailable" ? 503 : 403;
      }
    } catch (error) {
      this.log(
        `a bad line from the token relay in husk ${huskId}: ${errorMessage(error)}`,
      );
      return;
    }
    await this.replyRelay(relay, id, status, body);
  }

  private async replyRelay(
    relay: HuskProcess,
    id: unknown,
    status: number,
    body: unknown,
  ): Promise<void> {
    try {
      await relay.write(`${JSON.stringify({ id, status, body })}\n`);
    } catch {
      // The relay exited; it is restarted separately.
    }
  }

  /**
   * Answers one `POST /mcp` body of the husk (#369): 400 for a body that is
   * not one JSON-RPC message, that names `huskId` or `turnId`, or that has a
   * `server` that is not an `McpServerName` (#920), and
   * otherwise the control plane's answer with the status of
   * `relayMcpStatus`. `headerTurnId` is the turn that the husk named in the
   * header `x-hd-turn-id` (#618), and goes on with `turnIdFrom: "husk"`; the
   * control plane checks it. With no header, the call goes on with the turn
   * that the host agent knows, or gets 403 `no-active-turn` when it knows
   * none. Without a connection, the call waits for a reconnect until
   * `mcpTimeoutMs`.
   */
  private async answerMcp(
    huskId: string,
    body: string,
    headerTurnId: string | null,
  ): Promise<{ status: number; body: McpAnswer }> {
    const checked = parseRelayBody(
      body,
      RelayMcpBodySchema,
      "The body is not one JSON-RPC message",
    );
    if (!checked.ok) return checked.answer;
    const call = relayMcpCall(body, checked.parsed, checked.data);
    if (headerTurnId !== null) {
      const answer = await this.requestMcp(huskId, headerTurnId, "husk", call);
      return { status: relayMcpStatus(answer), body: answer };
    }
    const turnId = this.runningTurns.get(huskId);
    if (turnId === undefined) {
      const answer: McpAnswer = {
        ok: false,
        error: {
          code: "no-active-turn",
          message: "No turn is running in this husk.",
        },
      };
      return { status: relayMcpStatus(answer), body: answer };
    }
    const answer = await this.requestMcp(huskId, turnId, "host", call);
    return { status: relayMcpStatus(answer), body: answer };
  }

  /**
   * Answers one `POST /wake` body of the husk (#771, W6): 400 for a body that
   * is not valid `RelayWakeRequestSchema`, such as one that names `huskId` or
   * `wakeId`, and otherwise the control plane's answer with the status of
   * `relayWakeStatus`. The husk never names itself: the host agent adds the
   * husk's ID and a new `wakeId`. A wake needs no running turn. Without a
   * connection, the wake waits for a reconnect until `wakeTimeoutMs`, and is
   * sent again with the same `wakeId` after each `register.accepted`.
   */
  private async answerWake(
    huskId: string,
    body: string,
  ): Promise<{ status: number; body: WakeAnswer }> {
    const checked = parseRelayBody(
      body,
      RelayWakeRequestSchema,
      "The wake is not valid",
    );
    if (!checked.ok) return checked.answer;
    const requestId = this.newRequestId();
    const wake: HuskWake = {
      type: "husk.wake",
      requestId,
      huskId,
      wakeId: crypto.randomUUID(),
      threadId: checked.data.threadId ?? null,
      text: checked.data.text,
    };
    const answer = await this.pend(
      requestId,
      "husk.wake",
      encodeControl(wake),
      this.options.wakeTimeoutMs ?? WAKE_TIMEOUT_MS,
    );
    return { status: relayWakeStatus(answer), body: answer };
  }

  // Stream channels

  private openStream(open: StreamOpen): void {
    const { channelId } = open;
    if (this.usedChannelIds.has(channelId)) {
      const channel = this.channels.get(channelId);
      this.channels.delete(channelId);
      channel?.ended("channel ID reused");
      this.send({
        type: "stream.close",
        channelId,
        reason: `channel ID ${channelId} was already used on this connection`,
      });
      return;
    }
    this.usedChannelIds.add(channelId);
    let huskChannels = 0;
    for (const channel of this.channels.values()) {
      if (this.channelHusks.get(channel) === open.huskId) huskChannels++;
    }
    if (huskChannels >= MAX_HUSK_CHANNELS) {
      this.log(
        `warning: refused channel ${channelId} of husk ${open.huskId}: ${huskChannels} channels are open`,
      );
      this.send({
        type: "stream.close",
        channelId,
        reason: TOO_MANY_CHANNELS_REASON,
      });
      return;
    }
    const transport = this.transport;
    // Credit goes back only once the data reaches the process in the husk.
    const channel = new StreamChannel(
      channelId,
      (frame) => this.sendFrame(transport, frame),
      (message) => this.sendFrame(transport, encodeControl(message)),
      true,
    );
    this.channels.set(channelId, channel);
    this.channelHusks.set(channel, open.huskId);
    const forget = () => {
      if (this.channels.get(channelId) === channel)
        this.channels.delete(channelId);
    };
    channel.onClose = forget;
    const closing = this.closingHusks.get(open.huskId);
    if (closing) {
      channel.close(closing);
      return;
    }
    if (this.husks.get(open.huskId) !== "running") {
      channel.close(`husk ${open.huskId} is not running`);
      return;
    }
    // A process that does not start must close its channel, to free its slot.
    try {
      if (open.kind === "terminal") {
        void this.serveTerminal(open, channel, forget);
      } else if (open.kind === "portal") {
        this.servePortal(open.huskId, open.port, channel);
      } else {
        this.serveAgentEvents(open.huskId, channel);
      }
    } catch (error) {
      this.log(
        `starting channel ${channelId} in husk ${open.huskId}: ${errorMessage(error)}`,
      );
      channel.close(`could not start a process in husk ${open.huskId}`);
    }
  }

  /**
   * Joins a channel to one TCP connection to a port in the husk. Code in the
   * husk listens on the port, so `connect.mjs` runs as husk.
   */
  private servePortal(
    huskId: string,
    port: number,
    channel: StreamChannel,
  ): void {
    const connection = this.driver.open(
      huskId,
      ["node", HUSK_FILES.connect, "--tcp", String(port)],
      "husk",
    );
    this.pipe(huskId, channel, connection, async () =>
      (await connection.exited) === NOTHING_LISTENS_EXIT_CODE
        ? `Nothing listens on port ${port} in husk ${huskId}.`
        : `The server on port ${port} in husk ${huskId} closed the connection.`,
    );
  }

  /**
   * Attaches a channel to the session of the husk's shared tmux server, as
   * `husk`, in a PTY. If the session is gone, tmux makes it again in the
   * unit's server.
   */
  private async serveTerminal(
    open: Extract<StreamOpen, { kind: "terminal" }>,
    channel: StreamChannel,
    forget: () => void,
  ): Promise<void> {
    const { huskId, channelId } = open;
    const terminal: TerminalChannel = {
      huskId,
      channel,
      size: { cols: open.cols, rows: open.rows },
    };
    this.terminals.set(channelId, terminal);
    channel.onClose = () => {
      forget();
      this.terminals.delete(channelId);
    };
    // Keep input that arrives during the check for the PTY.
    const early: Uint8Array[] = [];
    channel.onData = (data) => early.push(data);

    let exitCode: number;
    try {
      ({ exitCode } = await this.driver.exec(
        huskId,
        ["sh", "-c", TERMINAL_CHECK],
        { user: "husk", timeoutMs: TERMINAL_CHECK_TIMEOUT_MS },
      ));
    } catch (error) {
      if (error instanceof IncusLostError) {
        if (!channel.closed)
          channel.close(this.incusLostClose(huskId, channel));
        return;
      }
      exitCode = -1;
      this.log(
        `checking the terminal in husk ${huskId}: ${errorMessage(error)}`,
      );
    }
    // A pause, stop, or delete can close the channel during the check.
    if (channel.closed) return;
    if (exitCode !== 0) {
      channel.close(exitCode === 3 ? NO_TERMINAL_REASON : TERMINAL_DOWN_REASON);
      return;
    }

    let pty: HuskTerminal;
    try {
      pty = this.driver.openTerminal(
        huskId,
        [
          "tmux",
          "-L",
          TERMINAL_TMUX_SOCKET,
          "-N",
          "new-session",
          "-A",
          "-s",
          open.session,
          "-c",
          REPO_DIR,
        ],
        terminal.size,
      );
    } catch (error) {
      this.log(
        `starting the terminal in husk ${huskId}: ${errorMessage(error)}`,
      );
      channel.close(TERMINAL_DOWN_REASON);
      return;
    }
    terminal.pty = pty;
    this.pipe(huskId, channel, pty, async () => {
      const code = await pty.exited;
      if (code !== 0 && pty.lastPauseMs >= TERMINAL_STALL_MS) {
        return TERMINAL_STALLED_REASON;
      }
      return `The terminal ended: tmux exited with code ${code}.`;
    });
    for (const data of early) channel.onData?.(data);
  }

  /**
   * Runs a pause, stop, or delete job body. First it closes every open
   * channel of the husk (agent-events, portal, and terminal) with
   * `stream.close` and `reason`, which kills its process or PTY in the husk.
   * Until the body ends, a new channel for the husk closes at once with
   * `reason`. So no channel is open while a reclaim or the backup runs or the
   * driver acts, and no data frame goes out after the husk changes state.
   */
  private async closingChannels<T>(
    huskId: string,
    reason: string,
    body: () => Promise<T>,
  ): Promise<T> {
    this.closingHusks.set(huskId, reason);
    try {
      for (const channel of [...this.channels.values()]) {
        if (this.channelHusks.get(channel) === huskId) channel.close(reason);
      }
      return await body();
    } finally {
      this.closingHusks.delete(huskId);
    }
  }

  /** Joins a channel to one connection to the agent runner's socket in the husk. */
  private serveAgentEvents(huskId: string, channel: StreamChannel): void {
    const runner = this.driver.open(
      huskId,
      ["node", HUSK_FILES.connect, this.options.runnerSocket ?? RUNNER_SOCKET],
      "root",
    );
    // The bytes go through unchanged. The host agent only reads the turn
    // messages that say which turn runs, for `husk.mcp` (#592).
    const fromRunner = new LineDecoder();
    this.pipe(
      huskId,
      channel,
      runner,
      () => "The agent runner closed the connection.",
      (data) => {
        for (const line of fromRunner.push(data)) {
          this.watchRunnerLine(huskId, line);
        }
      },
    );
    const toRunner = new LineDecoder();
    const write = channel.onData;
    channel.onData = (data) => {
      for (const line of toRunner.push(data)) {
        this.watchControlPlaneLine(huskId, line);
      }
      write?.(data);
    };
  }

  /** Reads a `turn.start` or `turn.resume` line to the runner. */
  private watchControlPlaneLine(huskId: string, line: string): void {
    const message = parseTurnLine(line);
    if (message?.type === "turn.start" && typeof message.turnId === "string") {
      this.runningTurns.set(huskId, message.turnId);
    } else if (
      message?.type === "turn.resume" &&
      Array.isArray(message.turns)
    ) {
      // The control plane lists the turn that it still counts as running.
      const turn: unknown = message.turns.at(-1);
      const turnId =
        turn && typeof turn === "object" && "turnId" in turn
          ? turn.turnId
          : undefined;
      if (typeof turnId === "string") this.runningTurns.set(huskId, turnId);
      else this.runningTurns.delete(huskId);
    }
  }

  /** Reads a `turn.ended` line from the runner. */
  private watchRunnerLine(huskId: string, line: string): void {
    // Most lines are `turn.event`; parse only the lines that can end a turn.
    if (!line.includes('"turn.ended"')) return;
    const message = parseTurnLine(line);
    if (
      message?.type === "turn.ended" &&
      message.turnId === this.runningTurns.get(huskId)
    ) {
      this.runningTurns.delete(huskId);
    }
  }

  /** Logs one line for a channel that closes because Incus was lost, and gives its reason. */
  private incusLostClose(huskId: string, channel: StreamChannel): string {
    this.log(
      `channel ${channel.channelId} in husk ${huskId} closes: Incus lost the connection`,
    );
    return INCUS_LOST_REASON(huskId);
  }

  /**
   * Joins a channel to a child process in a husk. Credit goes back only once
   * the child has the bytes. Output is read only while the channel has
   * credit, so the child waits too. When the output ends, the channel closes
   * with `endReason()` once every byte is sent. When the channel closes, the
   * child is killed.
   */
  private pipe(
    huskId: string,
    channel: StreamChannel,
    child: HuskProcess,
    endReason: () => string | Promise<string>,
    onOutput?: (data: Uint8Array) => void,
  ): void {
    const onClose = channel.onClose;
    const closed = new Promise<void>((resolve) => {
      channel.onClose = (reason) => {
        onClose?.(reason);
        child.kill();
        resolve();
      };
    });

    let writes = Promise.resolve();
    channel.onData = (data) => {
      writes = writes.then(async () => {
        try {
          await child.write(data);
        } catch {
          return;
        }
        channel.credit(data.length);
      });
    };

    void (async () => {
      const reader = child.stdout.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || channel.closed) break;
          onOutput?.(value);
          channel.write(value);
          // Stop reading at the credit window, so the child waits too.
          if (channel.bufferedBytes > 0) {
            await Promise.race([
              new Promise<void>((resolve) => {
                channel.onDrain = resolve;
              }),
              closed,
            ]);
          }
        }
      } catch (error) {
        this.log(
          `reading channel ${channel.channelId} in husk ${huskId}: ${errorMessage(error)}`,
        );
      }
      if (channel.closed) return;
      const reason = (await child.incusLost)
        ? this.incusLostClose(huskId, channel)
        : await endReason();
      if (channel.closed) return;
      if (channel.bufferedBytes === 0) channel.close(reason);
      else channel.onDrain = () => channel.close(reason);
    })();
  }
}

/** One line of the `agent-events` channel as an object, or undefined. */
function parseTurnLine(
  line: string,
): { type?: unknown; turnId?: unknown; turns?: unknown } | undefined {
  try {
    const message: unknown = JSON.parse(line);
    return message && typeof message === "object" ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parses one relay body (`POST /mcp` or `POST /wake`) as JSON and checks it
 * with `schema` (#918). A body that is not JSON gets 400 "The body is not
 * JSON.", and a body that `schema` refuses gets 400 `<invalid>: <the error>`.
 * `parsed` is the `JSON.parse` value before `schema`, which keeps every key
 * of the body (#920).
 */
function parseRelayBody<T>(
  body: string,
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { message: string } };
  },
  invalid: string,
):
  | { ok: true; data: T; parsed: unknown }
  | {
      ok: false;
      answer: { status: number; body: ReturnType<typeof unavailable> };
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {
      ok: false,
      answer: {
        status: RELAY_BAD_REQUEST_STATUS,
        body: unavailable("The body is not JSON."),
      },
    };
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) {
    return {
      ok: false,
      answer: {
        status: RELAY_BAD_REQUEST_STATUS,
        body: unavailable(`${invalid}: ${checked.error.message}`),
      },
    };
  }
  return { ok: true, data: checked.data, parsed };
}

function unavailable(message: string): {
  ok: false;
  error: { code: "unavailable"; message: string };
} {
  return { ok: false, error: { code: "unavailable", message } };
}
