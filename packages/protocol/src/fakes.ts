import {
  AGENT_EVENTS_CLOSED_REASON,
  AGENT_EVENTS_DETACH_TIMEOUT_MS,
  type AgentRunnerInput,
  AgentRunnerInputSchema,
  type AgentRunnerOutputLine,
  type ClaudeCodeEvent,
  type Effort,
  type ModelChoice,
  type RunnerHarness,
  type RunnerTurnEvent,
  runnerAcceptsHarness,
  TURN_EVENT_BUFFER_MAX_BYTES,
  TURN_START_OPTIONAL_FIELDS,
  type TurnEnded,
  type TurnOutcome,
  type TurnResume,
  type TurnStart,
  type TurnStarted,
  turnHarness,
} from "./agent-events.ts";
import type { Harness } from "./harness.ts";
import type {
  Backup,
  Capacity,
  ControlPlaneMessage,
  EnvRequest,
  EnvResponse,
  HostMessage,
  HuskMcp,
  HuskMcpResult,
  HuskServicesReport,
  HuskState,
  HuskStateReport,
  HuskWake,
  HuskWakeResult,
  InstanceKind,
  IntegrationName,
  Job,
  JobError,
  JobMessage,
  JobResult,
  JobResultMessage,
  McpServerName,
  RegisterAccepted,
  RegisterRejected,
  ServicesReport,
  StreamOpen,
  TokenRequest,
  TokenResponse,
} from "./host-protocol.ts";
import type { RelayWakeRequest } from "./husk.ts";
import type { JsonRpcCall } from "./json-rpc.ts";
import { type GithubTokenRequest, generateTurnToken } from "./projects.ts";
import type { TurnSeed } from "./transcript-seed.ts";
import { checkProtocolVersion, PROTOCOL_VERSION } from "./versioning.ts";
import {
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeControl,
  encodeLine,
  type Frame,
  LineDecoder,
  peekRegisterVersion,
  StreamChannel,
  type Transport,
} from "./wire.ts";

// In-memory fakes of each side of the host protocol, for other tracks' tests.
// Both talk only through encoded frames on a Transport, so every message they
// exchange passes through the validators.

const now = () => new Date().toISOString();

/** Routes binary frames and stream control messages to open channels. */
class Channels {
  private readonly open = new Map<number, StreamChannel>();
  /** Every channel ID used on the current connection, open or closed. */
  private readonly used = new Set<number>();

  constructor(
    private readonly transport: () => Transport | undefined,
    /** Called once when an open channel closes, from either side. */
    private readonly onClosed?: (channelId: number) => void,
  ) {}

  private send(frame: Frame): void {
    const transport = this.transport();
    if (transport && !transport.closed) transport.send(frame);
  }

  isUsed(channelId: number): boolean {
    return this.used.has(channelId);
  }

  get(channelId: number): StreamChannel | undefined {
    return this.open.get(channelId);
  }

  add(channelId: number): StreamChannel {
    const channel = new StreamChannel(
      channelId,
      (frame) => this.send(frame),
      (message) => {
        if (message.type === "stream.close" && this.open.delete(channelId)) {
          this.onClosed?.(channelId);
        }
        this.send(encodeControl(message));
      },
    );
    this.open.set(channelId, channel);
    this.used.add(channelId);
    return channel;
  }

  /** Refuses an open for a used ID: closes that ID, and any channel open on it. */
  reject(channelId: number, reason: string): void {
    const channel = this.open.get(channelId);
    if (this.open.delete(channelId)) this.onClosed?.(channelId);
    channel?.ended(reason);
    this.send(encodeControl({ type: "stream.close", channelId, reason }));
  }

  /** Handles a binary frame or a stream message. Returns false for other messages. */
  handle(frame: Frame | HostMessage | ControlPlaneMessage): boolean {
    if (frame instanceof Uint8Array) {
      const { channelId, payload } = decodeStreamFrame(frame);
      this.open.get(channelId)?.receive(payload);
      return true;
    }
    if (typeof frame === "string") return false;
    if (frame.type === "stream.credit") {
      this.open.get(frame.channelId)?.granted(frame.bytes);
      return true;
    }
    if (frame.type === "stream.close") {
      const channel = this.open.get(frame.channelId);
      if (this.open.delete(frame.channelId)) this.onClosed?.(frame.channelId);
      channel?.ended(frame.reason);
      return true;
    }
    return false;
  }

  /** A dropped connection closes every channel; the next connection may reuse IDs. */
  dropAll(): void {
    const channels = [...this.open.values()];
    this.open.clear();
    this.used.clear();
    for (const channel of channels) this.onClosed?.(channel.channelId);
    for (const channel of channels) channel.ended("connection dropped");
  }
}

export interface FakeHostAgentOptions {
  hostId: string;
  hostAgentVersion?: string;
  protocolVersion?: number;
  /** What the host says in `register` that it runs husks as. Default `"vm"`. */
  instanceKind?: InstanceKind;
  /**
   * What the host reports in `capacity`, after `register.accepted` and
   * after each `stop` and `delete`. A function can give a new value each
   * time, such as more free memory after a stop. Default: 16 CPUs, 62 GiB.
   */
  capacity?: Capacity | (() => Capacity);
  /** When false, jobs keep running until `completeJobs()`. Default true. */
  autoComplete?: boolean;
  /**
   * A job for which this returns true keeps running until `completeJobs()`,
   * also with `autoComplete`, so a test can hold one job (#780).
   */
  hold?: (job: Job) => boolean;
  /** Answers `exec` jobs. Default: exit code 0, the command echoed on stdout. */
  exec?: (job: Extract<Job, { kind: "exec" }>) => {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  /**
   * Answers `build-template` jobs, such as with a failure and its reason.
   * Default: success, with the template
   * `template-<project ID>-<12 characters of the commit>-s<secrets version>`.
   */
  buildTemplate?: (job: Extract<Job, { kind: "build-template" }>) => JobResult;
  /**
   * The backup a `stop` job writes, or `null` for none.
   * Default: 1024 bytes, nothing dropped.
   */
  backup?: (job: Extract<Job, { kind: "stop" }>) => Backup | null;
  /**
   * The templates the host has. When set, a `spawn` from another template
   * fails with `no-template`, and each successful `build-template` adds its
   * template. Default: every template exists.
   */
  templates?: string[];
  /**
   * Fails a job before it runs, such as a `wake` or a `spawn` with
   * `no-capacity`. Return undefined to run the job. Default: no failures.
   */
  fail?: (job: Job) => JobError | undefined;
  /**
   * Fails the restore step of a `spawn` that has a backup to restore. Return
   * the error message, or undefined to restore. The spawn fails with
   * `restore-failed`, the husk stays `failed`, and the backup stays.
   * Default: every restore succeeds.
   */
  failRestore?: (job: Extract<Job, { kind: "spawn" }>) => string | undefined;
  /** Serves a channel the control plane opens. Default: echo every byte back. */
  onStream?: (open: StreamOpen, channel: StreamChannel) => void;
}

const defaultCapacity: Capacity = {
  cpus: { total: 16, free: 16 },
  memoryMiB: { total: 63488, free: 63488 },
  diskGiB: { total: 50, free: 50 },
  gpus: [],
};

/**
 * A host agent that keeps its husks in memory. It registers, reports
 * capacity, answers jobs once per job ID, reports husk state, serves stream
 * channels, and relays token requests.
 */
export class FakeHostAgent {
  /** Each husk's current state. */
  readonly husks = new Map<string, HuskState>();
  /** How many times each job ID started running. A retried job ID stays at 1. */
  readonly runs = new Map<string, number>();
  /** Each husk's backup, kept by `stop` and by `delete` with `keepBackup`. */
  readonly backups = new Map<string, Backup>();
  /** The templates the host has, if the `templates` option is set. */
  readonly templates?: Set<string>;
  /** The rejection, if the control plane refused `register`. */
  rejected?: RegisterRejected;
  /**
   * The size of each open `terminal` channel, by channel ID: the size in
   * `stream.open`, then each `terminal.resize`. The entry goes when the
   * channel closes. A resize for any other channel changes nothing.
   */
  readonly terminalSizes = new Map<number, { cols: number; rows: number }>();
  /**
   * The `deletedProjectIds` of each `templates.prune` received, oldest
   * first. The fake only records them; it deletes no template.
   */
  readonly templatePrunes: string[][] = [];
  private transport?: Transport;
  private readonly running = new Map<string, JobMessage>();
  /** Running jobs whose `finish` has started, such as a spawn that waits for its token. */
  private readonly finishing = new Set<string>();
  private readonly results = new Map<string, JobResult>();
  private readonly unacked = new Set<string>();
  private readonly channels = new Channels(
    () => this.transport,
    (channelId) => this.terminalSizes.delete(channelId),
  );
  /** Unanswered token requests, sent again after each `register.accepted`. */
  private readonly tokenRequests = new Map<
    string,
    {
      message: TokenRequest;
      resolve: (response: TokenResponse["response"]) => void;
    }
  >();
  /** Unanswered `husk.mcp` messages, sent again after each `register.accepted`. */
  private readonly mcpRequests = new Map<
    string,
    {
      message: HuskMcp;
      resolve: (response: HuskMcpResult["response"]) => void;
    }
  >();
  /** Unanswered `husk.wake` messages, sent again after each `register.accepted`. */
  private readonly wakeRequests = new Map<
    string,
    {
      message: HuskWake;
      resolve: (response: HuskWakeResult["response"]) => void;
    }
  >();
  private readonly envRequests = new Map<
    string,
    (response: EnvAnswer) => void
  >();
  private nextRequestId = 1;
  private registered?: (reply: RegisterAccepted | RegisterRejected) => void;

  constructor(private readonly options: FakeHostAgentOptions) {
    if (options.templates) this.templates = new Set(options.templates);
  }

  get connected(): boolean {
    return this.transport !== undefined && !this.transport.closed;
  }

  /** Jobs that have started but not finished. */
  get runningJobIds(): string[] {
    return [...this.running.keys()];
  }

  /** Registers on a new connection and resolves with the control plane's answer. */
  connect(transport: Transport): Promise<RegisterAccepted | RegisterRejected> {
    this.transport = transport;
    transport.onFrame = (frame) => this.receive(frame);
    transport.onClose = () => {
      if (this.transport === transport) this.transport = undefined;
      this.channels.dropAll();
    };
    const reply = new Promise<RegisterAccepted | RegisterRejected>(
      (resolve) => {
        this.registered = resolve;
      },
    );
    this.send({
      type: "register",
      hostId: this.options.hostId,
      hostAgentVersion: this.options.hostAgentVersion ?? "0.0.0-fake",
      protocolVersion: this.options.protocolVersion ?? PROTOCOL_VERSION,
      instanceKind: this.options.instanceKind ?? "vm",
      husks: [...this.husks].map(([huskId, state]) => ({ huskId, state })),
    });
    return reply;
  }

  /** Drops the connection, as a network failure would. */
  disconnect(): void {
    this.transport?.close();
  }

  /**
   * Closes an open channel from the host side with a reason, as the real
   * host agent does before a husk pauses, stops, or is deleted.
   */
  closeStream(channelId: number, reason: string): void {
    this.channels.get(channelId)?.close(reason);
  }

  /**
   * Finishes every running job. Only needed with `autoComplete: false`.
   * A `spawn` still waits for its clone token, so await its result.
   */
  completeJobs(): void {
    for (const jobId of [...this.running.keys()]) void this.finish(jobId);
  }

  /**
   * What `apiKeyHelper` in `huskId` would ask for. `turnId` is the turn that
   * the husk names in the relay header `x-hd-turn-id` (#616); without it, the
   * request has no `turnId`, as from an older husk.
   */
  requestTurnToken(
    huskId: string,
    turnId?: string,
  ): Promise<TokenResponse["response"]> {
    return this.requestToken(huskId, {
      kind: "turn",
      ...(turnId === undefined ? {} : { turnId }),
    });
  }

  /**
   * What the git credential helper in `huskId` would ask for. `turnId` is as
   * in `requestTurnToken`.
   */
  requestGithubToken(
    huskId: string,
    request: GithubTokenRequest,
    turnId?: string,
  ): Promise<TokenResponse["response"]> {
    return this.requestToken(huskId, {
      kind: "github",
      ...request,
      ...(turnId === undefined ? {} : { turnId }),
    });
  }

  /**
   * What the real host agent asks for in a `spawn` or `wake` job, or, with a
   * build job's ID, in a `build-template` job. The fake never sends it on its
   * own.
   */
  requestEnv(huskId: string): Promise<EnvAnswer> {
    const requestId = `env-${this.nextRequestId++}`;
    const response = new Promise<EnvAnswer>((resolve) =>
      this.envRequests.set(requestId, resolve),
    );
    this.send({ type: "env.request", requestId, huskId });
    return response;
  }

  /**
   * Sends `husk.mcp` with one JSON-RPC message from `huskId`, made during
   * turn `turnId`, as the real host agent does for each `POST /mcp`, and
   * resolves with the answer. `turnIdFrom` is `host` by default, as for a
   * call without the relay header `x-hd-turn-id`; pass `husk` for a call
   * that named its turn (#616). The fake sends an unanswered one again after
   * each `register.accepted`, with the same `requestId`, `turnId`, and
   * `turnIdFrom`. It never sends `husk.mcp` on its own. `server` goes into
   * `husk.mcp` unchanged (#493). When a test gives none, the message has no
   * `server`, as from an older host agent, which means `hd`.
   */
  callMcp(
    huskId: string,
    turnId: string,
    message: JsonRpcCall,
    turnIdFrom: HuskMcp["turnIdFrom"] = "host",
    server?: McpServerName,
  ): Promise<HuskMcpResult["response"]> {
    const requestId = `mcp-${this.nextRequestId++}`;
    const request: HuskMcp = {
      type: "husk.mcp",
      requestId,
      huskId,
      turnId,
      turnIdFrom,
      ...(server === undefined ? {} : { server }),
      message,
    };
    const response = new Promise<HuskMcpResult["response"]>((resolve) =>
      this.mcpRequests.set(requestId, { message: request, resolve }),
    );
    this.send(request);
    return response;
  }

  /**
   * Sends `husk.wake` with the body of one `POST /wake` from `huskId`, as the
   * real host agent does for each `hd-wake` call (#771), and resolves with
   * the answer. It needs no turn. The fake makes a new `wakeId` for each
   * call, and sends an unanswered one again after each `register.accepted`,
   * with the same `requestId` and `wakeId`. It never sends `husk.wake` on its
   * own.
   */
  sendWake(
    huskId: string,
    request: RelayWakeRequest,
  ): Promise<HuskWakeResult["response"]> {
    const requestId = `wake-${this.nextRequestId++}`;
    const message: HuskWake = {
      type: "husk.wake",
      requestId,
      huskId,
      wakeId: crypto.randomUUID(),
      threadId: request.threadId ?? null,
      text: request.text,
    };
    const response = new Promise<HuskWakeResult["response"]>((resolve) =>
      this.wakeRequests.set(requestId, { message, resolve }),
    );
    this.send(message);
    return response;
  }

  /**
   * Sends `husk.services` with the report a test gives, as the real host
   * agent does for each line of `hd-services watch`. The fake never sends
   * it on its own.
   */
  reportServices(huskId: string, report: ServicesReport): void {
    this.send({ type: "husk.services", huskId, ...report, at: now() });
  }

  private requestToken(
    huskId: string,
    request: TokenRequest["request"],
  ): Promise<TokenResponse["response"]> {
    const requestId = `token-${this.nextRequestId++}`;
    const message: TokenRequest = {
      type: "token.request",
      requestId,
      huskId,
      request,
    };
    const response = new Promise<TokenResponse["response"]>((resolve) =>
      this.tokenRequests.set(requestId, { message, resolve }),
    );
    this.send(message);
    return response;
  }

  private send(message: HostMessage): void {
    if (this.connected) this.transport?.send(encodeControl(message));
  }

  private receive(frame: Frame): void {
    if (this.channels.handle(frame)) return;
    const message = decodeControlPlaneMessage(frame as string);
    if (this.channels.handle(message)) return;
    switch (message.type) {
      case "register.accepted":
        this.sendCapacity();
        for (const jobId of this.unacked) this.sendResult(jobId);
        for (const pending of this.tokenRequests.values()) {
          this.send(pending.message);
        }
        for (const pending of this.mcpRequests.values()) {
          this.send(pending.message);
        }
        for (const pending of this.wakeRequests.values()) {
          this.send(pending.message);
        }
        this.registered?.(message);
        return;
      case "register.rejected":
        this.rejected = message;
        this.registered?.(message);
        return;
      case "job":
        this.startJob(message);
        return;
      case "job.ack":
        this.unacked.delete(message.jobId);
        return;
      case "stream.open":
        this.openStream(message);
        return;
      case "token.response":
        this.tokenRequests.get(message.requestId)?.resolve(message.response);
        this.tokenRequests.delete(message.requestId);
        return;
      case "husk.mcp.result":
        this.mcpRequests.get(message.requestId)?.resolve(message.response);
        this.mcpRequests.delete(message.requestId);
        return;
      case "husk.wake.result":
        this.wakeRequests.get(message.requestId)?.resolve(message.response);
        this.wakeRequests.delete(message.requestId);
        return;
      case "env.response": {
        const { type: _, requestId, ...answer } = message;
        this.envRequests.get(requestId)?.(answer);
        this.envRequests.delete(requestId);
        return;
      }
      case "terminal.resize":
        if (this.terminalSizes.has(message.channelId)) {
          const { cols, rows } = message;
          this.terminalSizes.set(message.channelId, { cols, rows });
        }
        return;
      case "templates.prune":
        this.templatePrunes.push(message.deletedProjectIds);
        return;
      case "heartbeat":
        return;
    }
  }

  private startJob(message: JobMessage): void {
    const { jobId } = message;
    if (this.results.has(jobId)) {
      this.sendResult(jobId);
      return;
    }
    if (this.running.has(jobId)) return;
    this.running.set(jobId, message);
    this.runs.set(jobId, (this.runs.get(jobId) ?? 0) + 1);
    if (
      (this.options.autoComplete ?? true) &&
      !this.options.hold?.(message.job)
    ) {
      queueMicrotask(() => void this.finish(jobId));
    }
  }

  private async finish(jobId: string): Promise<void> {
    const message = this.running.get(jobId);
    if (!message || this.finishing.has(jobId)) return;
    // The job stays running while it waits, so a repeated job ID does not run it again.
    this.finishing.add(jobId);
    const result = await this.run(message.job);
    this.finishing.delete(jobId);
    this.running.delete(jobId);
    this.results.set(jobId, result);
    this.unacked.add(jobId);
    this.sendResult(jobId);
  }

  private sendResult(jobId: string): void {
    const result = this.results.get(jobId);
    if (result) this.send({ type: "job.result", jobId, result });
  }

  private sendCapacity(): void {
    const { capacity } = this.options;
    this.send({
      type: "capacity",
      capacity:
        typeof capacity === "function"
          ? capacity()
          : (capacity ?? defaultCapacity),
    });
  }

  private async run(job: Job): Promise<JobResult> {
    const error = this.options.fail?.(job);
    if (error) return { ok: false, error };
    if (job.kind === "build-template") {
      const result = this.options.buildTemplate?.(job) ?? {
        ok: true,
        output: {
          kind: "build-template",
          template: `template-${job.project.id}-${job.baseCommit.slice(0, 12)}-s${job.secretsVersion}`,
        },
      };
      if (result.ok && result.output.kind === "build-template") {
        this.templates?.add(result.output.template);
      }
      return result;
    }
    const state = this.husks.get(job.huskId);
    const fail = (code: JobError["code"], message: string): JobResult => ({
      ok: false,
      error: { code, message },
    });
    if (
      job.kind === "delete" &&
      !job.keepBackup &&
      (!state || state === "deleted")
    ) {
      // Removes a backup that a lifecycle delete kept.
      this.backups.delete(job.huskId);
      return { ok: true, output: { kind: "delete", huskId: job.huskId } };
    }
    if (job.kind !== "spawn" && (!state || state === "deleted")) {
      return fail("husk-not-found", `no husk ${job.huskId}`);
    }
    switch (job.kind) {
      case "spawn": {
        if (this.husks.has(job.huskId)) {
          return fail("invalid-state", `husk ${job.huskId} already exists`);
        }
        if (this.templates && !this.templates.has(job.template)) {
          return fail("no-template", `no template ${job.template}`);
        }
        this.setState(job.huskId, "creating");
        // Like the real host agent, ask for a token to clone the repo (#64).
        // A project with no repo has no clone, so no token (#1032).
        const repo = job.project.repo;
        if (repo !== null) {
          const clone = await this.requestGithubToken(job.huskId, {
            repo,
            permission: "read",
          });
          if (!clone.ok) {
            const reason = `no token to clone ${repo}: ${clone.error.message}`;
            this.setState(job.huskId, "failed", `spawn failed: ${reason}`);
            return fail("internal", reason);
          }
        }
        if (
          job.restoreFrom !== undefined &&
          this.backups.has(job.restoreFrom)
        ) {
          const message = this.options.failRestore?.(job);
          if (message !== undefined) {
            this.setState(job.huskId, "failed", `spawn failed: ${message}`);
            return fail("restore-failed", message);
          }
        }
        this.setState(job.huskId, "running");
        return {
          ok: true,
          output: {
            kind: "spawn",
            huskId: job.huskId,
            // A restore deletes the backup, so a second restore finds none.
            restored:
              job.restoreFrom !== undefined &&
              this.backups.delete(job.restoreFrom),
          },
        };
      }
      case "pause":
        if (state !== "running") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        this.setState(job.huskId, "paused");
        return { ok: true, output: { kind: "pause", huskId: job.huskId } };
      case "wake":
        if (state !== "paused" && state !== "stopped") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        this.setState(job.huskId, "running");
        return { ok: true, output: { kind: "wake", huskId: job.huskId } };
      case "stop": {
        if (state !== "running" && state !== "paused") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        const backup =
          this.options.backup === undefined
            ? { bytes: 1024, dropped: [] }
            : this.options.backup(job);
        if (backup) this.backups.set(job.huskId, backup);
        this.setState(job.huskId, "stopped");
        this.sendCapacity();
        return {
          ok: true,
          output: { kind: "stop", huskId: job.huskId, backup },
        };
      }
      case "delete":
        if (!job.keepBackup) this.backups.delete(job.huskId);
        this.setState(job.huskId, "deleted");
        this.sendCapacity();
        return { ok: true, output: { kind: "delete", huskId: job.huskId } };
      case "exec": {
        if (state !== "running") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        const output = this.options.exec?.(job) ?? {
          exitCode: 0,
          stdout: `${job.command.join(" ")}\n`,
          stderr: "",
        };
        return {
          ok: true,
          output: { kind: "exec", huskId: job.huskId, ...output },
        };
      }
    }
  }

  private setState(huskId: string, state: HuskState, reason?: string): void {
    this.husks.set(huskId, state);
    this.send({ type: "husk.state", huskId, state, reason, at: now() });
  }

  private openStream(open: StreamOpen): void {
    if (this.channels.isUsed(open.channelId)) {
      this.channels.reject(
        open.channelId,
        `channel ID ${open.channelId} was already used on this connection`,
      );
      return;
    }
    const channel = this.channels.add(open.channelId);
    const state = this.husks.get(open.huskId);
    if (state !== "running") {
      channel.close(`husk ${open.huskId} is not running`);
      return;
    }
    if (open.kind === "terminal") {
      const { cols, rows } = open;
      this.terminalSizes.set(open.channelId, { cols, rows });
    }
    if (this.options.onStream) this.options.onStream(open, channel);
    else channel.onData = (data) => channel.write(data);
  }
}

export interface FakeControlPlaneOptions {
  /** The protocol version this control plane speaks. Default: PROTOCOL_VERSION. */
  protocolVersion?: number;
  /** Sent in `register.accepted`; the fake sends `heartbeat` this often. Default 10 s. */
  heartbeatIntervalMs?: number;
  /** When false, never sends `heartbeat`, as a control plane that hangs would. Default true. */
  heartbeats?: boolean;
  /** Answers token requests. Default: a fresh turn token, and a fake GitHub token as the creator. */
  tokens?: (request: TokenRequest) => TokenResponse["response"];
  /** Answers `env.request`, such as with a test's entries or an error. Default: no entries. */
  env?: (request: EnvRequest) => EnvAnswer;
  /**
   * Answers `husk.mcp` with the `response` of `husk.mcp.result`. Undefined
   * sends no answer, as when the connection drops first. Default: a
   * notification is accepted, and a request gets the JSON-RPC error -32601
   * (method not found).
   */
  mcp?: (request: HuskMcp) => HuskMcpResult["response"] | undefined;
  /**
   * Answers `husk.wake` with the `response` of `husk.wake.result` (#771).
   * Undefined sends no answer, as when the connection drops first. Default:
   * the wake is queued in the turn `wake-turn-<wakeId>`.
   */
  wake?: (request: HuskWake) => HuskWakeResult["response"] | undefined;
}

/** The body of `env.response`, without `type` and `requestId`. */
export type EnvAnswer =
  | Omit<Extract<EnvResponse, { ok: true }>, "type" | "requestId">
  | Omit<Extract<EnvResponse, { ok: false }>, "type" | "requestId">;

interface PendingJob {
  hostId: string;
  message: JobMessage;
  result: Promise<JobResult>;
  resolve: (result: JobResult) => void;
}

/**
 * A control plane that accepts host agents, sends them jobs, and records
 * every result and husk state report. Jobs without a result are resent when
 * their host reconnects.
 */
export class FakeControlPlane {
  /** Every `job.result` received, including repeats. */
  readonly results: JobResultMessage[] = [];
  readonly stateReports: HuskStateReport[] = [];
  /** Every `husk.services` received. */
  readonly servicesReports: HuskServicesReport[] = [];
  readonly capacity = new Map<string, Capacity>();
  /** Every `register.rejected` sent. */
  readonly rejections: RegisterRejected[] = [];
  /** Every `husk.mcp` received, including repeats. */
  readonly mcpRequests: HuskMcp[] = [];
  /** Every `husk.wake` received, including repeats. */
  readonly wakeRequests: HuskWake[] = [];
  private readonly connections = new Map<string, Transport>();
  private readonly channels = new Map<string, Channels>();
  private readonly pending = new Map<string, PendingJob>();
  /** Each `build-template` job sent, by job ID, for the token rule. */
  /** The running builds. A build of a project with no repo gets no token (#1032). */
  private readonly builds = new Map<
    string,
    { hostId: string; repo: string | null }
  >();
  private readonly heartbeatTimers = new Map<
    Transport,
    ReturnType<typeof setInterval>
  >();
  private nextChannelId = 1;

  constructor(private readonly options: FakeControlPlaneOptions = {}) {}

  /** Serves a new host connection. */
  accept(transport: Transport): void {
    let hostId: string | undefined;
    transport.onFrame = (frame) => {
      const channels = hostId ? this.channels.get(hostId) : undefined;
      if (channels?.handle(frame)) return;
      // Like the hub, check the version before the strict decode, so an
      // older agent's `register` gets `register.rejected`.
      const version = peekRegisterVersion(frame as string);
      if (version !== undefined && this.refuseProtocol(transport, version)) {
        return;
      }
      const message = decodeHostMessage(frame as string);
      if (channels?.handle(message)) return;
      if (message.type === "register") {
        hostId = message.hostId;
        this.register(transport, message);
      } else if (hostId) {
        this.receive(hostId, message);
      }
    };
    transport.onClose = () => {
      clearInterval(this.heartbeatTimers.get(transport));
      this.heartbeatTimers.delete(transport);
      if (hostId && this.connections.get(hostId) === transport) {
        this.connections.delete(hostId);
        this.channels.get(hostId)?.dropAll();
      }
    };
  }

  isConnected(hostId: string): boolean {
    return this.connections.has(hostId);
  }

  /**
   * Sends a job and resolves with its result. Sending a job ID again sends
   * the same job again, as a retry would; the host agent must not run it twice.
   */
  sendJob(
    hostId: string,
    job: Job,
    jobId: string = crypto.randomUUID(),
  ): Promise<JobResult> {
    let pending = this.pending.get(jobId);
    if (!pending) {
      let resolve!: (result: JobResult) => void;
      const result = new Promise<JobResult>((r) => {
        resolve = r;
      });
      pending = {
        hostId,
        message: { type: "job", jobId, job },
        result,
        resolve,
      };
      this.pending.set(jobId, pending);
      if (job.kind === "build-template") {
        this.builds.set(jobId, { hostId, repo: job.project.repo });
      }
    }
    this.send(hostId, pending.message);
    return pending.result;
  }

  /** Opens a stream channel to a husk on `hostId`. */
  openStream(
    hostId: string,
    open: Omit<Extract<StreamOpen, { kind: "terminal" }>, "type" | "channelId">,
  ): StreamChannel;
  openStream(
    hostId: string,
    open: Omit<Extract<StreamOpen, { kind: "portal" }>, "type" | "channelId">,
  ): StreamChannel;
  openStream(
    hostId: string,
    open: Omit<
      Extract<StreamOpen, { kind: "agent-events" }>,
      "type" | "channelId"
    >,
  ): StreamChannel;
  openStream(hostId: string, open: Record<string, unknown>): StreamChannel {
    const channels = this.channels.get(hostId);
    if (!channels || !this.isConnected(hostId)) {
      throw new Error(`host ${hostId} is not connected`);
    }
    const channelId = this.nextChannelId++;
    const channel = channels.add(channelId);
    this.send(hostId, {
      ...open,
      type: "stream.open",
      channelId,
    } as StreamOpen);
    return channel;
  }

  /**
   * Sends `terminal.resize` for `channel`, a channel this control plane
   * opened. The fake does not check the channel's kind, so a test can check
   * that a host agent ignores a resize for another kind.
   */
  resizeTerminal(
    hostId: string,
    channel: StreamChannel,
    cols: number,
    rows: number,
  ): void {
    this.send(hostId, {
      type: "terminal.resize",
      channelId: channel.channelId,
      cols,
      rows,
    });
  }

  /**
   * Sends `templates.prune` with these deleted project IDs. The fake never
   * sends it on its own, not even after `register.accepted`.
   */
  pruneTemplates(hostId: string, deletedProjectIds: string[]): void {
    this.send(hostId, { type: "templates.prune", deletedProjectIds });
  }

  private send(hostId: string, message: ControlPlaneMessage): void {
    const transport = this.connections.get(hostId);
    if (transport && !transport.closed) transport.send(encodeControl(message));
  }

  /** Sends `register.rejected` and closes if the version is not ours. */
  private refuseProtocol(transport: Transport, version: number): boolean {
    const required = this.options.protocolVersion ?? PROTOCOL_VERSION;
    const check = checkProtocolVersion(version, required);
    if (check.ok) return false;
    const rejection: RegisterRejected = {
      type: "register.rejected",
      reason: "incompatible-protocol",
      message: check.message,
      requiredProtocolVersion: required,
    };
    this.rejections.push(rejection);
    transport.send(encodeControl(rejection));
    queueMicrotask(() => transport.close());
    return true;
  }

  private register(
    transport: Transport,
    message: Extract<HostMessage, { type: "register" }>,
  ): void {
    if (this.refuseProtocol(transport, message.protocolVersion)) return;
    const old = this.connections.get(message.hostId);
    this.connections.set(message.hostId, transport);
    if (old && old !== transport) old.close();
    this.channels.get(message.hostId)?.dropAll();
    this.channels.set(
      message.hostId,
      new Channels(() => this.connections.get(message.hostId)),
    );
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? 10_000;
    this.send(message.hostId, {
      type: "register.accepted",
      heartbeatIntervalMs,
    });
    // Like a real control plane, send a heartbeat every interval, so a host
    // agent that drops a silent connection stays connected.
    clearInterval(this.heartbeatTimers.get(transport));
    if (this.options.heartbeats !== false) {
      const timer = setInterval(() => {
        if (!transport.closed) {
          transport.send(encodeControl({ type: "heartbeat", sentAt: now() }));
        }
      }, heartbeatIntervalMs);
      // A test that leaves a connection open does not keep the process running.
      timer.unref();
      this.heartbeatTimers.set(transport, timer);
    }
    for (const pending of this.pending.values()) {
      if (pending.hostId === message.hostId) {
        this.send(message.hostId, pending.message);
      }
    }
  }

  private receive(hostId: string, message: HostMessage): void {
    switch (message.type) {
      case "capacity":
        this.capacity.set(hostId, message.capacity);
        return;
      case "job.result": {
        this.results.push(message);
        this.send(hostId, { type: "job.ack", jobId: message.jobId });
        const pending = this.pending.get(message.jobId);
        this.pending.delete(message.jobId);
        pending?.resolve(message.result);
        return;
      }
      case "husk.state":
        this.stateReports.push(message);
        return;
      case "husk.services":
        this.servicesReports.push(message);
        return;
      case "token.request":
        this.send(hostId, {
          type: "token.response",
          requestId: message.requestId,
          response:
            this.refuseBuildToken(hostId, message) ??
            (this.options.tokens ?? defaultTokens)(message),
        });
        return;
      case "env.request":
        this.send(hostId, {
          type: "env.response",
          requestId: message.requestId,
          ...(this.options.env?.(message) ?? {
            ok: true,
            entries: [],
            portalUrl: null,
            threadId: null,
          }),
        });
        return;
      case "husk.mcp": {
        this.mcpRequests.push(message);
        const response = (this.options.mcp ?? defaultMcp)(message);
        if (response) {
          this.send(hostId, {
            type: "husk.mcp.result",
            requestId: message.requestId,
            response,
          });
        }
        return;
      }
      case "husk.wake": {
        this.wakeRequests.push(message);
        const response = (this.options.wake ?? defaultWake)(message);
        if (response) {
          this.send(hostId, {
            type: "husk.wake.result",
            requestId: message.requestId,
            response,
          });
        }
        return;
      }
      case "register":
      case "heartbeat":
      case "stream.close":
      case "stream.credit":
        return;
    }
  }

  /**
   * The token rule for a `build-template` job, whose ID is in `huskId`: only
   * a `github` `read` token for the project's repo, while the job runs, to
   * the host that runs it. Returns the refusal, or undefined to answer.
   */
  private refuseBuildToken(
    hostId: string,
    message: TokenRequest,
  ): TokenResponse["response"] | undefined {
    const build = this.builds.get(message.huskId);
    if (!build) return undefined;
    const { request } = message;
    if (
      build.hostId !== hostId ||
      !this.pending.has(message.huskId) ||
      request.kind !== "github"
    ) {
      return {
        ok: false,
        error: {
          code: "no-active-turn",
          message: `build ${message.huskId} is not running on this host`,
        },
      };
    }
    if (build.repo === null) {
      return {
        ok: false,
        error: {
          code: "project-has-no-repo",
          message: `build ${message.huskId} is for a project with no repo`,
        },
      };
    }
    if (request.repo !== build.repo || request.permission !== "read") {
      return {
        ok: false,
        error: {
          code: "repo-not-allowed",
          message: `a build gets only read access to ${build.repo}`,
        },
      };
    }
    return undefined;
  }
}

function defaultTokens(request: TokenRequest): TokenResponse["response"] {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  if (request.request.kind === "turn") {
    return { ok: true, kind: "turn", token: generateTurnToken(), expiresAt };
  }
  return {
    ok: true,
    kind: "github",
    token: "ghs_fake",
    expiresAt,
    identity: { kind: "creator", login: "fake-creator" },
  };
}

function defaultWake(request: HuskWake): HuskWakeResult["response"] {
  return { ok: true, turnId: `wake-turn-${request.wakeId}` };
}

function defaultMcp(request: HuskMcp): HuskMcpResult["response"] {
  const { message } = request;
  if (!("id" in message)) return { ok: true, accepted: true };
  return {
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `no method ${message.method}` },
    },
  };
}

export interface FakeAgentRunnerOptions {
  /** The Claude Code events a turn prints before it ends. Default: none. */
  events?: (start: TurnStart) => ClaudeCodeEvent[];
  /** When false, turns keep running until `finishTurns()`. Default true. */
  autoComplete?: boolean;
  /** How long running turns stay alive with no open channel. Default 5 minutes. */
  detachTimeoutMs?: number;
  /** Maximum buffered event bytes per turn. Default 64 MiB. */
  eventBufferMaxBytes?: number;
  /**
   * The optional `turn.start` fields this runner accepts, which it reports in
   * `runner.accepts`. Null acts as an older runner from before #336: it sends
   * no `runner.accepts` and accepts no optional field. The runner ignores a
   * `turn.start` with an optional field it does not accept, as an older
   * runner ignores a line it cannot parse. Default: every field in
   * `TURN_START_OPTIONAL_FIELDS`.
   */
  turnStartFields?: readonly string[] | null;
  /**
   * The `harnesses` this runner reports in `runner.accepts` (#1062). Absent
   * reports none, as a runner before #1062, which runs only `claude-code`.
   * The runner ignores a `turn.start` whose harness it cannot run.
   */
  harnesses?: RunnerHarness[];
}

interface FakeTurnBuffer {
  lastSeq: number;
  bytes: number;
  entries: { event: RunnerTurnEvent; bytes: number }[];
}

/**
 * An agent runner that follows the turn rules in agent-events.ts without
 * Claude Code. Attach it to a husk's `agent-events` channel, for example from
 * `FakeHostAgent`'s `onStream`.
 */
export class FakeAgentRunner {
  /** How many times each turn ID started a Claude Code process. */
  readonly starts = new Map<string, number>();
  /** The `model` of each turn ID's `turn.start`, as the runner started it. */
  readonly models = new Map<string, ModelChoice | null>();
  /** The `effort` of each turn ID's `turn.start`, or undefined if it had none. */
  readonly efforts = new Map<string, Effort | undefined>();
  /** The `ghToken` of each turn ID's `turn.start`, as the runner started it. */
  readonly ghTokens = new Map<string, string | null>();
  /** The `integrations` of each turn ID's `turn.start`, or undefined if it had none (#493). */
  readonly integrations = new Map<string, IntegrationName[] | undefined>();
  /** The harness of each turn ID's `turn.start` (`turnHarness`), as the runner started it (#1062). */
  readonly harnesses = new Map<string, Harness>();
  /** The `seed` of each turn ID's `turn.start`, or undefined if it had none (#1086). */
  readonly seeds = new Map<string, TurnSeed | undefined>();
  /** Turns whose Claude Code process is running. */
  readonly running = new Set<string>();
  /** Every `turn.ack` turn ID received, in order. */
  readonly acks: string[] = [];
  /** Every `turn.resume` message received, in order. */
  readonly resumes: TurnResume[] = [];
  /** How many `runner.hello` messages the runner received. */
  hellos = 0;
  /** Turn IDs of each `turn.start` ignored for an optional field the runner does not accept, in order. */
  readonly refusedStarts: string[] = [];
  /** `turn.ended` messages not yet acked, oldest first. */
  private readonly unacked = new Map<string, TurnEnded>();
  private readonly startedInfo = new Map<string, TurnStarted>();
  private readonly buffers = new Map<string, FakeTurnBuffer>();
  private channel?: StreamChannel;
  private liveTurns = new Set<string>();
  private detachTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: FakeAgentRunnerOptions = {}) {}

  /** Unacked ended turn IDs, oldest first. */
  get unackedTurnIds(): string[] {
    return [...this.unacked.keys()];
  }

  /** How many events are buffered for `turnId`. */
  bufferedEventCount(turnId: string): number {
    return this.buffers.get(turnId)?.entries.length ?? 0;
  }

  /** Serves a new `agent-events` channel. Waits for `turn.resume` to replay. */
  attach(channel: StreamChannel): void {
    clearTimeout(this.detachTimer);
    this.detachTimer = undefined;
    this.channel = channel;
    this.liveTurns = new Set();
    const lines = new LineDecoder();
    channel.onData = (data) => {
      for (const line of lines.push(data)) {
        this.receive(AgentRunnerInputSchema.parse(JSON.parse(line)));
      }
    };
    channel.onClose = () => {
      if (this.channel !== channel) return;
      this.channel = undefined;
      this.liveTurns = new Set();
      if (this.running.size > 0) this.startDetachTimer();
    };
  }

  /** Emits one Claude Code event for a running turn (live if attached, buffered either way). */
  pushEvent(turnId: string, event: ClaudeCodeEvent): void {
    if (!this.running.has(turnId)) return;
    let buffer = this.buffers.get(turnId);
    if (!buffer) {
      buffer = { lastSeq: 0, bytes: 0, entries: [] };
      this.buffers.set(turnId, buffer);
    }
    const seq = ++buffer.lastSeq;
    const message: RunnerTurnEvent = { type: "turn.event", turnId, seq, event };
    const maxBytes =
      this.options.eventBufferMaxBytes ?? TURN_EVENT_BUFFER_MAX_BYTES;
    const bytes = encodeLine(message).length;
    if (bytes <= maxBytes) {
      while (buffer.entries.length > 0 && buffer.bytes + bytes > maxBytes) {
        const dropped = buffer.entries.shift();
        if (dropped) buffer.bytes -= dropped.bytes;
      }
      buffer.entries.push({ event: message, bytes });
      buffer.bytes += bytes;
    }
    if (this.liveTurns.has(turnId)) this.send(message);
  }

  /** Completes every running turn. Only needed with `autoComplete: false`. */
  finishTurns(): void {
    for (const turnId of [...this.running]) {
      this.end(turnId, { status: "completed" });
    }
  }

  /** Stops the detach timer, as at the end of a test. */
  close(): void {
    clearTimeout(this.detachTimer);
    this.detachTimer = undefined;
  }

  private startDetachTimer(): void {
    clearTimeout(this.detachTimer);
    const timeoutMs =
      this.options.detachTimeoutMs ?? AGENT_EVENTS_DETACH_TIMEOUT_MS;
    this.detachTimer = setTimeout(() => {
      this.detachTimer = undefined;
      if (this.channel) return;
      for (const turnId of [...this.running]) {
        this.end(turnId, {
          status: "failed",
          reason: AGENT_EVENTS_CLOSED_REASON,
        });
      }
    }, timeoutMs);
    this.detachTimer.unref?.();
  }

  private receive(message: AgentRunnerInput): void {
    const accepted =
      this.options.turnStartFields === undefined
        ? TURN_START_OPTIONAL_FIELDS
        : this.options.turnStartFields;
    switch (message.type) {
      case "runner.hello":
        this.hellos++;
        if (accepted !== null) {
          this.send({
            type: "runner.accepts",
            turnStartFields: [...accepted],
            ...(this.options.harnesses
              ? { harnesses: this.options.harnesses }
              : {}),
          });
        }
        return;
      case "turn.resume":
        this.onResume(message);
        return;
      case "turn.start": {
        const refused = TURN_START_OPTIONAL_FIELDS.some(
          (field) => message[field] !== undefined && !accepted?.includes(field),
        );
        const harness = turnHarness(message);
        const runnable = runnerAcceptsHarness(
          { harnesses: this.options.harnesses },
          harness,
        );
        if (refused || !runnable) {
          this.refusedStarts.push(message.turnId);
          return;
        }
        const ended = this.unacked.get(message.turnId);
        if (ended) this.send(ended);
        if (this.starts.has(message.turnId)) return;
        this.starts.set(message.turnId, 1);
        this.models.set(message.turnId, message.model);
        this.efforts.set(message.turnId, message.effort);
        this.ghTokens.set(message.turnId, message.ghToken);
        this.integrations.set(message.turnId, message.integrations);
        this.harnesses.set(message.turnId, harness);
        this.seeds.set(message.turnId, message.seed);
        this.running.add(message.turnId);
        this.liveTurns.add(message.turnId);
        const started: TurnStarted = {
          type: "turn.started",
          turnId: message.turnId,
          threadId: message.threadId,
          senderUserId: message.senderUserId,
        };
        this.startedInfo.set(message.turnId, started);
        this.send(started);
        for (const event of this.options.events?.(message) ?? []) {
          this.pushEvent(message.turnId, event);
        }
        if (this.options.autoComplete ?? true) {
          this.end(message.turnId, { status: "completed" });
        }
        return;
      }
      case "turn.stop":
        if (this.running.has(message.turnId)) {
          this.liveTurns.add(message.turnId);
          this.end(message.turnId, message.outcome);
        }
        return;
      case "turn.ack":
        this.acks.push(message.turnId);
        this.unacked.delete(message.turnId);
        this.buffers.delete(message.turnId);
        this.startedInfo.delete(message.turnId);
        return;
    }
  }

  private onResume(message: TurnResume): void {
    this.resumes.push(message);
    const cursors = new Map(
      message.turns.map((cursor) => [cursor.turnId, cursor.afterSeq]),
    );
    // Stop any running turn that the control plane already ended while away.
    // Its outcome is sent once in the unacked loop below.
    for (const turnId of [...this.running]) {
      if (!cursors.has(turnId)) {
        this.end(turnId, {
          status: "failed",
          reason: AGENT_EVENTS_CLOSED_REASON,
        });
      }
    }
    for (const [turnId, afterSeq] of cursors) {
      const isRunning = this.running.has(turnId);
      const ended = this.unacked.get(turnId);
      if (!isRunning && !ended) continue;
      if (afterSeq === 0) {
        const started = this.startedInfo.get(turnId);
        if (started) this.send(started);
      }
      const buffer = this.buffers.get(turnId);
      if (buffer) {
        let expected = afterSeq + 1;
        for (const { event } of buffer.entries) {
          if (event.seq <= afterSeq) continue;
          if (event.seq > expected) {
            this.send({
              type: "turn.dropped",
              turnId,
              dropped: event.seq - expected,
              afterSeq: expected - 1,
              throughSeq: event.seq - 1,
            });
          }
          this.send(event);
          expected = event.seq + 1;
        }
        if (buffer.lastSeq >= expected) {
          this.send({
            type: "turn.dropped",
            turnId,
            dropped: buffer.lastSeq - expected + 1,
            afterSeq: expected - 1,
            throughSeq: buffer.lastSeq,
          });
        }
      }
      if (ended) this.send(ended);
      else this.liveTurns.add(turnId);
    }
    for (const [turnId, ended] of this.unacked) {
      if (!cursors.has(turnId)) this.send(ended);
    }
  }

  private end(turnId: string, outcome: TurnOutcome): void {
    this.running.delete(turnId);
    const ended: TurnEnded = { type: "turn.ended", turnId, outcome };
    this.unacked.set(turnId, ended);
    if (this.liveTurns.has(turnId)) this.send(ended);
    this.liveTurns.delete(turnId);
    if (this.running.size === 0) {
      clearTimeout(this.detachTimer);
      this.detachTimer = undefined;
    }
  }

  private send(message: AgentRunnerOutputLine): void {
    if (this.channel && !this.channel.closed) {
      this.channel.write(encodeLine(message));
    }
  }
}
