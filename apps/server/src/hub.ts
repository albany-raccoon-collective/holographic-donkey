import {
  type Capacity,
  type ControlPlaneMessage,
  ControlPlaneMessageSchema,
  checkProtocolVersion,
  decodeHostMessage,
  decodeStreamFrame,
  type EnvAnswer,
  encodeControl,
  type Frame,
  type HostMessage,
  type HuskMcp,
  type HuskMcpResult,
  type HuskServicesReport,
  type HuskState,
  type HuskStateReport,
  type HuskWake,
  type HuskWakeResult,
  type InstanceKind,
  type Job,
  PROTOCOL_VERSION,
  peekRegisterVersion,
  type Register,
  StreamChannel,
  type StreamOpen,
  StreamOpenSchema,
  TERMINAL_SESSION,
  type TokenRequest,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import { JobQueue } from "./jobs.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import { type Candidate, type Need, pickHost, reserve } from "./scheduler.ts";

// The host hub: one connection per host agent, using wire.ts framing. Every
// frame received is validated with decodeHostMessage, and every frame sent is
// validated with ControlPlaneMessageSchema before it is encoded.

export const HEARTBEAT_INTERVAL_MS = 10_000;
/** The most `portal` channels open to one husk at a time. */
export const MAX_PORTAL_CHANNELS = 32;
/** The most opens that wait for a portal slot of one husk. */
export const MAX_PORTAL_WAITERS = 256;
/** An open that waits this long for a portal slot fails. */
const PORTAL_WAIT_MS = 30_000;

/** A portal open failed because the husk has no free portal slot in time. */
export class PortalBusyError extends Error {
  override name = "PortalBusyError";
}

interface PortalWaiter {
  grant(): void;
  fail(error: Error): void;
}
/** A `stream.open` without the fields that the hub fills in. */
type ChannelOpen<T = StreamOpen> = T extends unknown
  ? Omit<T, "type" | "channelId">
  : never;
/** Three missed heartbeats mean the connection is dead. */
const MISSED_HEARTBEATS = 3;

export interface HubHandlers {
  /** Answers a token request for a husk on this host. */
  token(
    hostId: string,
    request: TokenRequest,
  ): Promise<TokenResponse["response"]>;
  /**
   * Answers `env.request` for a husk at spawn or wake. It checks that the
   * husk is on this host. The answer holds secret values: never log it.
   */
  env(hostId: string, huskId: string): Promise<EnvAnswer>;
  /**
   * Answers `husk.mcp` for a husk on this host (#370), for the HD tools
   * and for each integration (#495). The hub has checked that the husk is
   * on this host.
   */
  mcp(hostId: string, request: HuskMcp): Promise<HuskMcpResult["response"]>;
  /**
   * Answers `husk.wake`, a wake of `hd-wake` (#771, W6). The handler
   * checks that the husk is on this host.
   */
  wake(hostId: string, request: HuskWake): Promise<HuskWakeResult["response"]>;
  huskState(hostId: string, report: HuskStateReport): Promise<void>;
  /** A husk's services report. The handler checks that the husk is on this host. */
  huskServices(hostId: string, report: HuskServicesReport): Promise<void>;
  /** Called after a host reports its capacity, which may show new room. */
  capacity(hostId: string): void;
  /** Called after a host registers and its pending jobs are resent. */
  registered(hostId: string): Promise<void>;
  /**
   * Called after a host registers, with its husks in `reportedHusks`. The
   * handler brings each husk VM to the state of its row (#1029). The hub
   * does not wait for it.
   */
  reconcileHusks?(hostId: string): Promise<void>;
  disconnected(hostId: string): void;
}

interface Connection {
  /** A number that no other connection of this process has (#937). */
  serial: number;
  hostId: string;
  transport: Transport;
  registered: boolean;
  /** When the host registered on this connection, as `now()`. */
  registeredAt?: number;
  capacity?: Capacity;
  /** The instance kind from `register` (#56 D7). It cannot change on a connection. */
  instanceKind?: InstanceKind;
  /**
   * The state of each husk that the host reported on this connection: the
   * `register` list, then each `husk.state` (#1029).
   */
  reported: Map<string, HuskState>;
  /** Open channels on this connection. */
  channels: Map<number, StreamChannel>;
  nextChannelId: number;
  lastHeardAt: number;
  timer?: ReturnType<typeof setInterval>;
  /** Frames are handled one at a time, in order. */
  queue: Promise<void>;
}

/**
 * True when a host reports a husk in a state that is more awake than the
 * state of its row: a failed row with any live state, a stopped row with a
 * paused or running VM, or a paused row with a running VM (#1029). A
 * `creating` report counts as awake, as Incus reports a VM that starts.
 */
export function moreAwake(reported: string, row: string): boolean {
  const awake = ["creating", "running"];
  if (row === "failed") return reported !== "failed" && reported !== "deleted";
  if (row === "stopped")
    return reported === "paused" || awake.includes(reported);
  if (row === "paused") return awake.includes(reported);
  return false;
}

/** The rule of `HostHub.isVmHost`, for one connection. */
function runsVms(connection: Connection): boolean {
  return connection.registered && connection.instanceKind === "vm";
}

/** The options of `HostHub.place`. */
export interface PlaceOptions {
  /** This host gets the husk if it has room, such as the host with a backup. */
  prefer?: string;
  /** With `prefer`, no other host gets the husk. */
  only?: boolean;
  /** Names the reservation for `unplace` and `hold`. */
  huskId?: string;
  /** Only a host of kind `vm` gets the husk, as for a project with nested Incus (#809). */
  vmOnly?: boolean;
}

export class HostHub {
  readonly jobs: JobQueue;
  handlers?: HubHandlers;
  private readonly connections = new Map<string, Connection>();
  /**
   * The hosts whose last `register` on this process was refused for its
   * protocol version, with no accepted `register` after it (#673).
   */
  private readonly refusedProtocol = new Set<string>();
  private nextSerial = 1;
  /**
   * The connection serial of the first send of each job that has no result
   * yet in this process (#937). A result that comes over another connection
   * is stored as `moved`. A server restart loses this map.
   */
  private readonly jobSentOn = new Map<string, number>();
  /**
   * The host's last capacity report, less the room reserved for husks: each
   * held reservation, and each other reservation made since that report.
   */
  private readonly reserved = new Map<string, Capacity>();
  /**
   * The named reservations in `reserved`, by host and husk ID. A held one
   * stays after a capacity report, because the report can come before the
   * spawn uses the room (#601). `release` ends the hold, and the next report
   * then drops it.
   */
  private readonly reservedFor = new Map<
    string,
    Map<string, { need: Need; held: boolean }>
  >();
  /** Open portal channels of each husk, and the opens that wait for a slot. */
  private readonly portalSlots = new Map<
    string,
    { open: number; waiting: PortalWaiter[] }
  >();
  /** The husk of each open portal channel. */
  private readonly portalChannels = new Map<StreamChannel, string>();
  /**
   * Called when a portal open of the husk starts to wait for a slot, so the
   * owner of idle portal channels can close one.
   */
  onPortalWait?: (huskId: string) => void;

  constructor(
    private readonly db: Db,
    kv: Kv,
    private readonly log: Logger,
    private readonly options: {
      heartbeatIntervalMs?: number;
      protocolVersion?: number;
      now?: () => number;
      /** How long an open waits for a portal slot. Default PORTAL_WAIT_MS. */
      portalWaitMs?: number;
    } = {},
  ) {
    this.jobs = new JobQueue(kv, (hostId, jobId, job) =>
      this.sendJob(hostId, jobId, job),
    );
  }

  private get heartbeatMs(): number {
    return this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  isConnected(hostId: string): boolean {
    return this.connections.get(hostId)?.registered === true;
  }

  /** The `registration` of `GET /hosts/release` for a host (#673). */
  registration(hostId: string): "accepted" | "refused-protocol" | "none" {
    if (this.isConnected(hostId)) return "accepted";
    return this.refusedProtocol.has(hostId) ? "refused-protocol" : "none";
  }

  /**
   * Serves a host agent's connection. `hostId` comes from the host token the
   * connection authenticated with; `register` must name the same host.
   */
  accept(transport: Transport, hostId: string): void {
    const connection: Connection = {
      serial: this.nextSerial++,
      hostId,
      transport,
      registered: false,
      reported: new Map(),
      channels: new Map(),
      nextChannelId: 1,
      lastHeardAt: this.now(),
      queue: Promise.resolve(),
    };
    transport.onFrame = (frame) => {
      connection.queue = connection.queue
        .then(() => this.receive(connection, frame))
        .catch((error) => {
          this.log.warn("host frame refused; closing the connection", {
            hostId,
            error,
          });
          transport.close();
        });
    };
    transport.onClose = () => this.dropped(connection);
  }

  /**
   * Picks a connected host with room for `need`, and reserves the room.
   * The next capacity report drops the reservation, unless `hold` holds it.
   */
  place(need: Need, options: PlaceOptions = {}): string | undefined {
    const { prefer, only = false, huskId, vmOnly = false } = options;
    const candidates: Candidate[] = [];
    for (const connection of this.connections.values()) {
      const capacity =
        this.reserved.get(connection.hostId) ?? connection.capacity;
      if (vmOnly && !runsVms(connection)) continue;
      if (connection.registered && capacity) {
        candidates.push({ hostId: connection.hostId, capacity });
      }
    }
    const preferred = candidates.filter((c) => c.hostId === prefer);
    const hostId =
      (preferred.length > 0 ? pickHost(preferred, need) : undefined) ??
      (only ? undefined : pickHost(candidates, need));
    if (hostId) {
      const current = candidates.find((c) => c.hostId === hostId)?.capacity;
      if (current) this.reserved.set(hostId, reserve(current, need));
      if (current && huskId) {
        const husks = this.reservedFor.get(hostId) ?? new Map();
        // Not held yet: if the caller fails before `hold`, the next report
        // frees the room.
        husks.set(huskId, { need, held: false });
        this.reservedFor.set(hostId, husks);
      }
    }
    return hostId;
  }

  /**
   * Holds the reservation of a husk whose spawn starts. If a capacity
   * report dropped it, such as during a template wait after `release`, this
   * reserves the room again. Does nothing for a host that is not connected.
   */
  hold(hostId: string, huskId: string, need: Need): void {
    const existing = this.reservedFor.get(hostId)?.get(huskId);
    if (existing) {
      existing.held = true;
      return;
    }
    const connection = this.connections.get(hostId);
    const current = this.reserved.get(hostId) ?? connection?.capacity;
    if (!connection?.registered || !current) return;
    this.reserved.set(hostId, reserve(current, need));
    const husks = this.reservedFor.get(hostId) ?? new Map();
    husks.set(huskId, { need, held: true });
    this.reservedFor.set(hostId, husks);
  }

  /**
   * Ends the hold of a husk's reservation, when its spawn ends or does not
   * start yet. The room stays reserved until the next capacity report,
   * which shows the room that the husk uses.
   */
  release(hostId: string, huskId: string): void {
    const existing = this.reservedFor.get(hostId)?.get(huskId);
    if (existing) existing.held = false;
  }

  /**
   * Gives back the room that `place` reserved for a husk that the server
   * did not spawn. After a capacity report that dropped the reservation,
   * this changes nothing.
   */
  unplace(hostId: string, huskId: string): void {
    const size = this.reservedFor.get(hostId)?.get(huskId)?.need.size;
    const current = this.reserved.get(hostId);
    if (!size || !current) return;
    this.reservedFor.get(hostId)?.delete(huskId);
    this.reserved.set(
      hostId,
      // A negative size adds the room back.
      reserve(current, {
        size: {
          cpus: -size.cpus,
          memoryMiB: -size.memoryMiB,
          diskGiB: -size.diskGiB,
        },
        gpus: 0,
      }),
    );
  }

  /**
   * The room that `place` sees on a host: its last capacity report, less
   * the reservations since then. Undefined for a host that is not connected
   * and registered, or that sent no report.
   */
  capacityOf(hostId: string): Capacity | undefined {
    const connection = this.connections.get(hostId);
    if (!connection?.registered || !connection.capacity) return undefined;
    return this.reserved.get(hostId) ?? connection.capacity;
  }

  /**
   * True for a connected and registered host of kind `vm` (#56 D7): the
   * only hosts that take a project with nested Incus, for its husks (#809)
   * and its template builds (#822). `place` with `vmOnly` uses the same
   * rule.
   */
  isVmHost(hostId: string): boolean {
    const connection = this.connections.get(hostId);
    return connection !== undefined && runsVms(connection);
  }

  /**
   * The husks that a connected and registered host reported, with the state
   * of its last report for each (#1029). A deleted husk is not in it.
   */
  reportedHusks(hostId: string): { huskId: string; state: HuskState }[] {
    const connection = this.connections.get(hostId);
    if (!connection?.registered) return [];
    return [...connection.reported].map(([huskId, state]) => ({
      huskId,
      state,
    }));
  }

  /** The hosts that are connected and registered. */
  connectedHostIds(): string[] {
    return [...this.connections.values()]
      .filter((connection) => connection.registered)
      .map((connection) => connection.hostId);
  }

  /** Sends `templates.prune` to a host, if it is connected and registered. */
  pruneTemplates(hostId: string, deletedProjectIds: string[]): void {
    const connection = this.connections.get(hostId);
    if (connection?.registered) {
      this.send(connection, { type: "templates.prune", deletedProjectIds });
    }
  }

  capacity(hostId: string): Capacity | undefined {
    return this.connections.get(hostId)?.capacity;
  }

  /** When the host registered on its open connection, or undefined if it is not connected. */
  connectedSince(hostId: string): Date | undefined {
    // A connection is in the map only after it registers.
    const at = this.connections.get(hostId)?.registeredAt;
    return at === undefined ? undefined : new Date(at);
  }

  /** Opens an `agent-events` channel to a husk. Throws if the host is not connected. */
  openAgentEvents(hostId: string, huskId: string): StreamChannel {
    return this.openChannel(hostId, { kind: "agent-events", huskId });
  }

  /**
   * Opens a `portal` channel to a TCP port in a husk. Each husk has at most
   * MAX_PORTAL_CHANNELS open; above that, the open waits for a free one, for
   * at most PORTAL_WAIT_MS. An abort of `signal` takes the open out of the
   * queue. The channel credits the host only when its reader calls `credit`.
   * Rejects if the host is not connected, or with PortalBusyError.
   */
  async openPortal(
    hostId: string,
    huskId: string,
    port: number,
    signal?: AbortSignal,
  ): Promise<StreamChannel> {
    let slots = this.portalSlots.get(huskId);
    if (!slots) {
      slots = { open: 0, waiting: [] };
      this.portalSlots.set(huskId, slots);
    }
    if (slots.open >= MAX_PORTAL_CHANNELS) {
      if (slots.waiting.length >= MAX_PORTAL_WAITERS) {
        throw new PortalBusyError("too many portal connections wait");
      }
      const queue = slots.waiting;
      await new Promise<void>((resolve, reject) => {
        const leave = (error: Error) => {
          const at = queue.indexOf(waiter);
          if (at >= 0) queue.splice(at, 1);
          clearTimeout(timer);
          signal?.removeEventListener("abort", aborted);
          reject(error);
        };
        const waiter: PortalWaiter = {
          grant: () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", aborted);
            resolve();
          },
          fail: leave,
        };
        const aborted = () => leave(new Error("the portal open was aborted"));
        const timer = setTimeout(
          () => leave(new PortalBusyError("no portal slot came free in time")),
          this.options.portalWaitMs ?? PORTAL_WAIT_MS,
        );
        if (signal?.aborted) return aborted();
        signal?.addEventListener("abort", aborted, { once: true });
        queue.push(waiter);
        this.onPortalWait?.(huskId);
      });
    } else {
      slots.open++;
    }
    // An abort while the slot was given: give the slot back.
    if (signal?.aborted) {
      this.freePortalSlot(huskId);
      throw new Error("the portal open was aborted");
    }
    try {
      const channel = this.openChannel(
        hostId,
        { kind: "portal", huskId, port },
        true,
      );
      this.portalChannels.set(channel, huskId);
      return channel;
    } catch (error) {
      this.freePortalSlot(huskId);
      throw error;
    }
  }

  /** Whether a portal open of the husk waits for a slot. */
  portalWaiting(huskId: string): boolean {
    return (this.portalSlots.get(huskId)?.waiting.length ?? 0) > 0;
  }

  /**
   * Opens a `terminal` channel to the shared tmux session of a husk. The
   * channel credits the host only when its reader calls `credit`. Throws if
   * the host is not connected.
   */
  openTerminal(
    hostId: string,
    huskId: string,
    size: { cols: number; rows: number },
  ): StreamChannel {
    return this.openChannel(
      hostId,
      { kind: "terminal", huskId, session: TERMINAL_SESSION, ...size },
      true,
    );
  }

  /** Sends `terminal.resize` for an open terminal channel. */
  resizeTerminal(
    hostId: string,
    channel: StreamChannel,
    size: { cols: number; rows: number },
  ): void {
    const connection = this.connections.get(hostId);
    if (
      channel.closed ||
      connection?.channels.get(channel.channelId) !== channel
    )
      return;
    this.send(connection, {
      type: "terminal.resize",
      channelId: channel.channelId,
      ...size,
    });
  }

  private openChannel(
    hostId: string,
    open: ChannelOpen,
    manualCredit = false,
  ): StreamChannel {
    const connection = this.connections.get(hostId);
    if (!connection?.registered) {
      throw new Error(`host ${hostId} is not connected`);
    }
    // Channel IDs are never reused on a connection. The open is checked
    // before the channel exists: a host agent drops an invalid open with
    // only a log line, and the channel would never close.
    const channelId = connection.nextChannelId;
    const message = StreamOpenSchema.parse({
      type: "stream.open",
      channelId,
      ...open,
    });
    connection.nextChannelId++;
    const channel: StreamChannel = new StreamChannel(
      channelId,
      (frame) => this.sendFrame(connection, frame),
      (message) => {
        if (message.type === "stream.close") this.channelEnded(channel);
        this.send(connection, message);
      },
      manualCredit,
    );
    connection.channels.set(channelId, channel);
    this.send(connection, message);
    return channel;
  }

  /** Frees the portal slot of a channel that closed, once. */
  private channelEnded(channel: StreamChannel): void {
    const huskId = this.portalChannels.get(channel);
    if (huskId === undefined) return;
    this.portalChannels.delete(channel);
    this.freePortalSlot(huskId);
  }

  /** Gives the slot to the next waiting open, or frees it. */
  private freePortalSlot(huskId: string): void {
    const slots = this.portalSlots.get(huskId);
    if (!slots) return;
    const next = slots.waiting.shift();
    if (next) {
      next.grant();
      return;
    }
    slots.open--;
    if (slots.open === 0) this.portalSlots.delete(huskId);
  }

  /** Closes every connection, as at shutdown. */
  closeAll(): void {
    for (const connection of this.connections.values()) {
      connection.transport.close();
    }
  }

  private async receive(connection: Connection, frame: Frame): Promise<void> {
    connection.lastHeardAt = this.now();
    if (frame instanceof Uint8Array) {
      if (!connection.registered)
        throw new Error("stream data before register");
      const { channelId, payload } = decodeStreamFrame(frame);
      connection.channels.get(channelId)?.receive(payload);
      return;
    }
    if (!connection.registered) {
      // An agent of another version can send a `register` that the strict
      // decode refuses. Check its version first, so it gets
      // `register.rejected`.
      const version = peekRegisterVersion(frame);
      if (version !== undefined && this.refuseProtocol(connection, version)) {
        return;
      }
    }
    const message = decodeHostMessage(frame);
    if (!connection.registered) {
      if (message.type !== "register") {
        throw new Error(`expected register, got ${message.type}`);
      }
      await this.register(connection, message);
      return;
    }
    await this.handle(connection, message);
  }

  private async register(
    connection: Connection,
    message: Register,
  ): Promise<void> {
    if (this.refuseProtocol(connection, message.protocolVersion)) return;
    if (message.hostId !== connection.hostId) {
      this.reject(connection, {
        reason: "unknown-host",
        message: `This host token belongs to host ${connection.hostId}, not ${message.hostId}.`,
      });
      return;
    }
    const old = this.connections.get(connection.hostId);
    this.connections.set(connection.hostId, connection);
    if (old && old !== connection) old.transport.close();
    // Accept before any await, so no other message to a registered host,
    // such as `templates.prune`, goes before `register.accepted`.
    connection.registered = true;
    connection.registeredAt = this.now();
    // Set with the register, so a sweep after `register.accepted` reads
    // this list (#1029).
    connection.reported = new Map(
      message.husks.map((husk) => [husk.huskId, husk.state]),
    );
    connection.instanceKind = message.instanceKind;
    this.refusedProtocol.delete(connection.hostId);
    this.send(connection, {
      type: "register.accepted",
      heartbeatIntervalMs: this.heartbeatMs,
    });
    // The kind cannot change during a connection, so register sets it (#56 D7).
    await this.db.query(
      "UPDATE hosts SET last_seen_at = now(), instance_kind = $2 WHERE id = $1",
      [connection.hostId, message.instanceKind],
    );
    connection.timer = setInterval(
      () => this.beat(connection),
      this.heartbeatMs,
    );
    this.log.info("host registered", {
      hostId: connection.hostId,
      hostAgentVersion: message.hostAgentVersion,
      husks: message.husks.length,
    });
    await this.reconcile(connection.hostId, message.husks);
    await this.jobs.resendPending(connection.hostId);
    await this.handlers?.registered(connection.hostId);
    // Jobs can take minutes, so the register does not wait for them.
    void this.handlers?.reconcileHusks?.(connection.hostId).catch((error) =>
      this.log.error("husk reconcile failed", {
        hostId: connection.hostId,
        error,
      }),
    );
  }

  /** Sends `register.rejected` if the host's protocol version is not ours. */
  private refuseProtocol(connection: Connection, version: number): boolean {
    const required = this.options.protocolVersion ?? PROTOCOL_VERSION;
    const check = checkProtocolVersion(version, required);
    if (check.ok) return false;
    this.refusedProtocol.add(connection.hostId);
    this.reject(connection, {
      reason: "incompatible-protocol",
      message: check.message,
      requiredProtocolVersion: required,
    });
    return true;
  }

  private reject(
    connection: Connection,
    rejection: {
      reason: "incompatible-protocol" | "unknown-host";
      message: string;
      requiredProtocolVersion?: number;
    },
  ): void {
    this.log.warn("host refused", {
      hostId: connection.hostId,
      reason: rejection.reason,
    });
    this.send(connection, { type: "register.rejected", ...rejection });
    queueMicrotask(() => connection.transport.close());
  }

  /**
   * Brings the husks table in line with `register.husks`. A husk the control
   * plane has on this host but the host does not list is gone.
   */
  private async reconcile(
    hostId: string,
    husks: Register["husks"],
  ): Promise<void> {
    const at = new Date(this.now()).toISOString();
    const listed = new Set(husks.map((husk) => husk.huskId));
    for (const husk of husks) {
      const known = await one(
        this.db,
        "SELECT state FROM husks WHERE id = $1 AND host_id = $2",
        [husk.huskId, hostId],
      );
      if (!known) {
        this.log.warn("host has a husk the control plane does not know", {
          hostId,
          huskId: husk.huskId,
        });
        continue;
      }
      // A VM that is more awake than its paused, stopped, or failed row
      // keeps the row's state: `reconcileHusks` brings the VM to the row's
      // state, or deletes or stops it (#1029). Before, the row took the
      // VM's state, so a failed husk ran again with no turn.
      if (
        known.state !== husk.state &&
        !moreAwake(husk.state, known.state as string)
      ) {
        await this.handlers?.huskState(hostId, {
          type: "husk.state",
          huskId: husk.huskId,
          state: husk.state,
          at,
          ...(husk.state === "failed"
            ? { reason: "The host reported the husk as failed." }
            : {}),
        });
      }
    }
    const ours = await this.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE host_id = $1 AND state NOT IN ('deleted', 'pending', 'creating')",
      [hostId],
    );
    for (const husk of ours) {
      if (listed.has(husk.id)) continue;
      await this.handlers?.huskState(hostId, {
        type: "husk.state",
        huskId: husk.id,
        state: "deleted",
        at,
      });
    }
  }

  private async handle(
    connection: Connection,
    message: HostMessage,
  ): Promise<void> {
    const { hostId } = connection;
    switch (message.type) {
      case "register":
        throw new Error("register sent twice");
      case "heartbeat":
        return;
      case "capacity":
        connection.capacity = message.capacity;
        this.afterReport(hostId, message.capacity);
        await this.db.query(
          "UPDATE hosts SET capacity = $2::text::jsonb WHERE id = $1",
          [hostId, JSON.stringify(message.capacity)],
        );
        this.handlers?.capacity(hostId);
        return;
      case "job.result": {
        // Only a job sent to this host may be completed by it.
        const owner = await this.jobs.hostOf(message.jobId);
        if (owner === hostId) {
          const sentOn = this.jobSentOn.get(message.jobId);
          this.jobSentOn.delete(message.jobId);
          await this.jobs.complete(
            message.jobId,
            message.result,
            sentOn !== undefined && sentOn !== connection.serial,
          );
        }
        this.send(connection, { type: "job.ack", jobId: message.jobId });
        return;
      }
      case "husk.state": {
        if (message.state === "deleted")
          connection.reported.delete(message.huskId);
        else connection.reported.set(message.huskId, message.state);
        const husk = await one(
          this.db,
          "SELECT 1 FROM husks WHERE id = $1 AND host_id = $2",
          [message.huskId, hostId],
        );
        if (husk) await this.handlers?.huskState(hostId, message);
        return;
      }
      case "husk.services":
        // The handler drops a report for a husk on another host.
        await this.handlers?.huskServices(hostId, message);
        return;
      case "stream.credit":
        connection.channels.get(message.channelId)?.granted(message.bytes);
        return;
      case "stream.close": {
        const channel = connection.channels.get(message.channelId);
        connection.channels.delete(message.channelId);
        if (channel) this.channelEnded(channel);
        channel?.ended(message.reason);
        return;
      }
      case "token.request": {
        // The host agent fills in huskId; it must be one of this host's husks,
        // or the ID of a template build sent to this host.
        const owned = await one(
          this.db,
          `SELECT 1 FROM husks WHERE id = $1 AND host_id = $2
           UNION ALL SELECT 1 FROM templates WHERE build_job_id = $1 AND host_id = $2`,
          [message.huskId, hostId],
        );
        const response: TokenResponse["response"] =
          owned && this.handlers
            ? await this.handlers.token(hostId, message).catch((error) => {
                this.log.error("token request failed", { hostId, error });
                return {
                  ok: false as const,
                  error: {
                    code: "unavailable" as const,
                    message: "The control plane could not make a token.",
                  },
                };
              })
            : {
                ok: false,
                error: {
                  code: "no-active-turn",
                  message: "This host has no such husk.",
                },
              };
        this.send(connection, {
          type: "token.response",
          requestId: message.requestId,
          response,
        });
        return;
      }
      case "husk.mcp":
        // Not in the frame queue: a tool call can take long, and a tool can
        // wait for a job result that comes in a later frame of this host.
        void this.answerMcp(connection, message);
        return;
      case "husk.wake":
        // Not in the frame queue either: the wake waits for the thread's
        // row lock, which a slow transaction can hold.
        void this.answerWake(connection, message);
        return;
      case "env.request": {
        const unavailable: EnvAnswer = {
          ok: false,
          error: {
            code: "unavailable",
            message: "The control plane could not read the secrets.",
          },
        };
        const answer: EnvAnswer = this.handlers
          ? await this.handlers
              .env(hostId, message.huskId)
              .catch((error: unknown) => {
                // Only the error's name: no message can carry a value.
                this.log.error("env request failed", {
                  hostId,
                  huskId: message.huskId,
                  errorName: error instanceof Error ? error.name : "unknown",
                });
                return unavailable;
              })
          : unavailable;
        if (!answer.ok) {
          this.log.warn("env request refused", {
            hostId,
            huskId: message.huskId,
            code: answer.error.code,
          });
        }
        this.send(connection, {
          type: "env.response",
          requestId: message.requestId,
          ...answer,
        });
        return;
      }
    }
  }

  /** Answers one `husk.mcp` with one `husk.mcp.result` for its `requestId`. */
  private async answerMcp(
    connection: Connection,
    message: HuskMcp,
  ): Promise<void> {
    const { hostId } = connection;
    const unavailable = (text: string): HuskMcpResult["response"] => ({
      ok: false,
      error: { code: "unavailable", message: text },
    });
    let response: HuskMcpResult["response"];
    try {
      // The host agent fills in huskId; it must be one of this host's husks.
      const owned = await one(
        this.db,
        "SELECT 1 FROM husks WHERE id = $1 AND host_id = $2",
        [message.huskId, hostId],
      );
      response = !owned
        ? {
            ok: false,
            error: {
              code: "no-active-turn",
              message: "This host has no such husk.",
            },
          }
        : this.handlers
          ? await this.handlers.mcp(hostId, message)
          : unavailable("The control plane is starting.");
    } catch (error) {
      this.log.error("husk mcp call failed", {
        hostId,
        huskId: message.huskId,
        error,
      });
      response = unavailable("The control plane could not run the call.");
    }
    try {
      this.send(connection, {
        type: "husk.mcp.result",
        requestId: message.requestId,
        response,
      });
    } catch (error) {
      // An answer that does not parse as husk.mcp.result.
      this.log.error("husk mcp answer refused", {
        hostId,
        huskId: message.huskId,
        error,
      });
      this.send(connection, {
        type: "husk.mcp.result",
        requestId: message.requestId,
        response: unavailable(
          "The control plane made an answer that is not valid.",
        ),
      });
    }
  }

  /** Answers one `husk.wake` with one `husk.wake.result` for its `requestId`. */
  private async answerWake(
    connection: Connection,
    message: HuskWake,
  ): Promise<void> {
    const { hostId } = connection;
    let response: HuskWakeResult["response"];
    try {
      response = this.handlers
        ? await this.handlers.wake(hostId, message)
        : {
            ok: false,
            error: {
              code: "unavailable",
              message: "The control plane is starting.",
            },
          };
    } catch (error) {
      this.log.error("husk wake failed", {
        hostId,
        huskId: message.huskId,
        error,
      });
      response = {
        ok: false,
        error: {
          code: "unavailable",
          message: "The control plane could not queue the wake.",
        },
      };
    }
    this.send(connection, {
      type: "husk.wake.result",
      requestId: message.requestId,
      response,
    });
  }

  private sendJob(hostId: string, jobId: string, job: Job): void {
    const connection = this.connections.get(hostId);
    if (!connection?.registered || connection.transport.closed) return;
    if (!this.jobSentOn.has(jobId))
      this.jobSentOn.set(jobId, connection.serial);
    this.send(connection, { type: "job", jobId, job });
  }

  private send(connection: Connection, message: ControlPlaneMessage): void {
    if (connection.transport.closed) return;
    connection.transport.send(
      encodeControl(ControlPlaneMessageSchema.parse(message)),
    );
  }

  private sendFrame(connection: Connection, frame: Frame): void {
    if (!connection.transport.closed) connection.transport.send(frame);
  }

  private beat(connection: Connection): void {
    if (
      this.now() - connection.lastHeardAt >
      this.heartbeatMs * MISSED_HEARTBEATS
    ) {
      this.log.warn("host missed heartbeats; closing", {
        hostId: connection.hostId,
      });
      connection.transport.close();
      return;
    }
    this.send(connection, {
      type: "heartbeat",
      sentAt: new Date(this.now()).toISOString(),
    });
  }

  /**
   * Starts the reservations of a host again from its new report. A held
   * reservation stays: the report may not show the room of its husk yet.
   */
  private afterReport(hostId: string, capacity: Capacity): void {
    const husks = this.reservedFor.get(hostId);
    let current = capacity;
    for (const [huskId, reservation] of husks ?? []) {
      if (reservation.held) current = reserve(current, reservation.need);
      else husks?.delete(huskId);
    }
    if (husks && husks.size > 0) {
      this.reserved.set(hostId, current);
    } else {
      this.reserved.delete(hostId);
      this.reservedFor.delete(hostId);
    }
  }

  private dropped(connection: Connection): void {
    if (connection.timer) clearInterval(connection.timer);
    const channels = [...connection.channels.values()];
    connection.channels.clear();
    for (const channel of channels) {
      this.channelEnded(channel);
      channel.ended("connection dropped");
    }
    if (this.connections.get(connection.hostId) !== connection) return;
    this.connections.delete(connection.hostId);
    this.reserved.delete(connection.hostId);
    this.reservedFor.delete(connection.hostId);
    if (connection.registered) {
      this.log.info("host disconnected", { hostId: connection.hostId });
      this.handlers?.disconnected(connection.hostId);
    }
  }
}
