import { z } from "zod";
import { EnvEntrySchema, PortalUrlPatternSchema } from "./env.ts";
import { JsonRpcCallSchema, JsonRpcResponseSchema } from "./json-rpc.ts";
import {
  GithubTokenRequestSchema,
  GithubTokenResponseSchema,
  HuskSizeSchema,
  IdSchema,
  ProjectSchema,
  TimestampSchema,
  TurnTokenResponseSchema,
} from "./projects.ts";
import { HUSK_WAKE_MAX_TEXT } from "./wakes.ts";

// Messages between the control plane and a host agent. The host agent opens
// one WebSocket to the control plane and keeps it open. Control messages
// travel as JSON text frames; stream data travels as binary frames (see
// wire.ts). The host agent's first message on every connection is `register`.

/** A husk's lifecycle state, as the host agent reports it. */
export const HuskStateSchema = z.enum([
  "creating",
  "running",
  "paused",
  "stopped",
  "deleted",
  "failed",
]);
export type HuskState = z.infer<typeof HuskStateSchema>;

/**
 * A husk ID: letters, digits, `-`, and `_`, as in the UUIDs the control
 * plane makes. It has no `.` or `/`, so it cannot be a path. The host agent
 * still never uses an ID as a path (see `stop`). Jobs, job outputs,
 * `register`, `husk.state`, and `stream.open` use it. `token.request` and
 * `env.request` do not, because there `huskId` can hold a build job's ID, and
 * job IDs can contain `:`.
 */
export const HuskIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "expected letters, digits, - and _");

const ResourceSchema = z.strictObject({
  total: z.number().min(0),
  free: z.number().min(0),
});

/** One GPU a host can pass through to a husk. */
export const GpuSchema = z.strictObject({
  /** The host's name for the card, such as its PCI address `0000:06:00.0`. */
  id: z.string().min(1),
  model: z.string().min(1),
  /** False while a husk holds it. */
  free: z.boolean(),
});

/** What a host has room for. Paused husks count as using their memory. */
export const CapacitySchema = z.strictObject({
  cpus: ResourceSchema,
  memoryMiB: ResourceSchema,
  diskGiB: ResourceSchema,
  gpus: z.array(GpuSchema),
});
export type Capacity = z.infer<typeof CapacitySchema>;

const HuskStateEntrySchema = z.strictObject({
  huskId: HuskIdSchema,
  state: HuskStateSchema,
});

// Connection

/**
 * What a host runs its husks as: Incus VMs, or unprivileged Incus system
 * containers. The host admin sets it for each host (#56 D1). It never
 * changes during a connection.
 */
export const InstanceKindSchema = z.enum(["vm", "container"]);
export type InstanceKind = z.infer<typeof InstanceKindSchema>;

/**
 * The host agent's first message on every connection, including after a
 * reconnect. `husks` lists every husk the host has, so the control plane can
 * reconcile what changed while it was away.
 */
export const RegisterSchema = z.strictObject({
  type: z.literal("register"),
  hostId: IdSchema,
  hostAgentVersion: z.string().min(1),
  protocolVersion: z.int().min(1),
  /** What this host runs its husks as. */
  instanceKind: InstanceKindSchema,
  husks: z.array(HuskStateEntrySchema),
});
export type Register = z.infer<typeof RegisterSchema>;

/**
 * The control plane accepted `register`. After this it resends every job it
 * has no result for, and the host agent resends every result the control
 * plane has not acknowledged with `job.ack`.
 */
export const RegisterAcceptedSchema = z.strictObject({
  type: z.literal("register.accepted"),
  /** How often each side sends `heartbeat`. Three missed ones mean the connection is dead. */
  heartbeatIntervalMs: z.int().min(100),
});
export type RegisterAccepted = z.infer<typeof RegisterAcceptedSchema>;

/** The control plane refused `register` and closes the connection. */
export const RegisterRejectedSchema = z.strictObject({
  type: z.literal("register.rejected"),
  reason: z.enum(["incompatible-protocol", "unknown-host"]),
  /** Says what to do, such as which protocol version the control plane needs. */
  message: z.string().min(1),
  requiredProtocolVersion: z.int().min(1).optional(),
});
export type RegisterRejected = z.infer<typeof RegisterRejectedSchema>;

/** Sent by each side every `heartbeatIntervalMs`. */
export const HeartbeatSchema = z.strictObject({
  type: z.literal("heartbeat"),
  sentAt: TimestampSchema,
});
export type Heartbeat = z.infer<typeof HeartbeatSchema>;

/** Sent after `register` and whenever capacity changes. */
export const CapacityMessageSchema = z.strictObject({
  type: z.literal("capacity"),
  capacity: CapacitySchema,
});
export type CapacityMessage = z.infer<typeof CapacityMessageSchema>;

// Jobs

export const SpawnJobSchema = z.strictObject({
  kind: z.literal("spawn"),
  huskId: HuskIdSchema,
  /**
   * The husk's project. With a null `repo` (#1032), the host agent asks for
   * no clone token, clones nothing, and sets no git author:
   * `/workspace/repo` stays the empty directory of the base image.
   */
  project: ProjectSchema,
  /** The stopped template instance to copy, such as the project's setup snapshot. */
  template: z.string().min(1),
  size: HuskSizeSchema,
  /** How many GPUs to pass through. 0 for none. */
  gpus: z.int().min(0),
  /**
   * The ID of an earlier husk of the same thread. The control plane sends
   * only such an ID, never the ID of another thread's husk. The host agent
   * finds the backup file from a hash of this ID (see `stop`), restores it
   * as the `husk` user after the clone, and then deletes the backup. The
   * output's `restored` says if it did. If the host has no backup for that
   * husk, the spawn still succeeds, with `restored: false`. If the restore
   * step fails, the spawn fails with `restore-failed` and keeps the backup.
   */
  restoreFrom: HuskIdSchema.optional(),
});
export const PauseJobSchema = z.strictObject({
  kind: z.literal("pause"),
  huskId: HuskIdSchema,
});
/**
 * Starts a paused or stopped husk. Before the VM starts, the host agent
 * sends `env.request`, and sets a stopped husk's size back from the size
 * that `stop` saved. If the project has no room for that size, the job
 * fails with `no-capacity` and the husk stays stopped.
 */
export const WakeJobSchema = z.strictObject({
  kind: z.literal("wake"),
  huskId: HuskIdSchema,
});
/**
 * Stops a running or paused husk, in this order:
 * 1. Back up the husk to one file in the backups directory under the host
 *    agent's state directory. The host agent names the file from a hash of
 *    the husk ID, as it names VMs, and never uses the ID as a path. The
 *    backup replaces the husk's earlier backup. A paused husk is resumed
 *    for the backup.
 * 2. Stop the VM.
 * 3. Shrink its quota: save its size on the instance, and set it to
 *    256 MiB and 1 CPU, so a stopped husk holds little of the project's
 *    limits. `wake` sets the size back.
 */
export const StopJobSchema = z.strictObject({
  kind: z.literal("stop"),
  huskId: HuskIdSchema,
});
/**
 * Deletes a husk. With `keepBackup`, the host agent keeps the husk's backup
 * for a later `spawn` with `restoreFrom`, as when the control plane deletes
 * an idle husk. Without it, the backup goes too, as when a thread is deleted.
 *
 * Without `keepBackup`, the job removes the husk's backup also when the husk
 * does not exist or is already deleted, and then succeeds. So a thread
 * delete after a lifecycle delete removes the kept backup. With
 * `keepBackup`, a husk that does not exist fails with `husk-not-found`.
 *
 * With `keepBackup`, the job can also fail with `invalid-state`. This
 * answer means that no backup has the husk's work: the husk stopped while
 * its guest did not answer, so the host agent could not make a backup. The
 * husk and its old backup stay as they are. The control plane may then
 * delete the husk without `keepBackup`, but only if no turn ran on it.
 * Without `keepBackup`, a `delete` does not fail with `invalid-state`.
 */
export const DeleteJobSchema = z.strictObject({
  kind: z.literal("delete"),
  huskId: HuskIdSchema,
  keepBackup: z.boolean().optional(),
});
export const ExecJobSchema = z.strictObject({
  kind: z.literal("exec"),
  huskId: HuskIdSchema,
  /** The program and its arguments, run without a shell. */
  command: z.array(z.string()).min(1),
  cwd: z.string().min(1).optional(),
  /** Never a secret value. Secrets reach a husk only through env.request (#80 D2). */
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.int().min(1).optional(),
});
/**
 * Builds a setup snapshot: the host agent clones the project's repo at
 * `baseCommit`, runs its `.agents/setup` as root, checks the result, and
 * keeps the stopped instance as a template. Only the control plane sends it, as it
 * sends every job. The output names the template, which later `spawn` jobs
 * give as `template`. A failed build has no template, and its error message
 * says why it failed, such as a failed setup or a changed runner unit.
 *
 * `.agents/setup` gets the project's secrets as environment variables. The
 * host agent gets them with `env.request`, never from this job.
 *
 * The control plane never sends this job for a project with no repo
 * (#1032). The host agent refuses such a job as a second guard.
 */
export const BuildTemplateJobSchema = z.strictObject({
  kind: z.literal("build-template"),
  project: ProjectSchema,
  /** The full SHA of the base branch commit to build from. */
  baseCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "expected a full lowercase commit SHA"),
  /**
   * The project's secrets version: a counter that each change to a project
   * secret increments. It is not a value. The host agent puts it in the
   * template's name, such as `tpl-<project>-<commit>-s<version>`, so a
   * rebuild at the same commit gets a new name.
   */
  secretsVersion: z.int().min(0),
});

export const JobSchema = z.discriminatedUnion("kind", [
  SpawnJobSchema,
  PauseJobSchema,
  WakeJobSchema,
  StopJobSchema,
  DeleteJobSchema,
  ExecJobSchema,
  BuildTemplateJobSchema,
]);
export type Job = z.infer<typeof JobSchema>;
export type JobKind = Job["kind"];

/** How long a host agent keeps a job ID after `job.ack`. */
export const JOB_ID_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Asks the host agent to run a job. The job ID makes it idempotent: a host
 * agent that already ran or is running a job ID does not run it again, and
 * answers with the result it has, or with the result once it has one. It
 * keeps each job ID and its result until `job.ack`, then for
 * `JOB_ID_RETENTION_MS` more. Both survive a host agent restart, so the host
 * agent persists them. The control plane never sends a job ID again after
 * that window.
 */
export const JobMessageSchema = z.strictObject({
  type: z.literal("job"),
  jobId: IdSchema,
  job: JobSchema,
});
export type JobMessage = z.infer<typeof JobMessageSchema>;

const HuskJobOutputSchema = (kind: "pause" | "wake" | "delete") =>
  z.strictObject({ kind: z.literal(kind), huskId: HuskIdSchema });

/**
 * A part of a backup that the host agent can drop to stay under the host's
 * size limit: `untracked` (untracked files that git does not ignore), and
 * `orb-backup` (`.amp/in/orb-backup/`).
 */
export const BackupPartSchema = z.enum(["untracked", "orb-backup"]);
export type BackupPart = z.infer<typeof BackupPartSchema>;

/** The backup that a `stop` wrote. */
export const BackupSchema = z.strictObject({
  /** The size of the backup file. */
  bytes: z.int().min(0),
  /**
   * The parts left out to stay under the host's size limit, in the order
   * the host agent dropped them: `untracked`, then `orb-backup`. Git refs
   * and the Claude Code session are never dropped. Empty when nothing was
   * dropped.
   */
  dropped: z.array(BackupPartSchema),
});
export type Backup = z.infer<typeof BackupSchema>;

export const JobOutputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("spawn"),
    huskId: HuskIdSchema,
    /** True if the host agent restored the `restoreFrom` husk's backup. */
    restored: z.boolean(),
  }),
  HuskJobOutputSchema("pause"),
  HuskJobOutputSchema("wake"),
  z.strictObject({
    kind: z.literal("stop"),
    huskId: HuskIdSchema,
    /**
     * `null` if the host agent wrote no backup. A husk of a project with no
     * repo (#1032) also gets a backup: its session and its files.
     */
    backup: BackupSchema.nullable(),
  }),
  HuskJobOutputSchema("delete"),
  z.strictObject({
    kind: z.literal("exec"),
    huskId: HuskIdSchema,
    exitCode: z.int(),
    stdout: z.string(),
    stderr: z.string(),
  }),
  z.strictObject({
    kind: z.literal("build-template"),
    /** The stopped template instance the build made. */
    template: z.string().min(1),
  }),
]);
export type JobOutput = z.infer<typeof JobOutputSchema>;

export const JobErrorSchema = z.strictObject({
  /**
   * `no-capacity`: the host or its Incus project has no room, such as for a
   * `spawn`, or for a `wake` that sets a stopped husk's size back.
   * `no-template`: a `spawn`'s template does not exist on the host, or the
   * host agent made it from another base VM and deleted it. The control
   * plane then builds a new template with `build-template`.
   * `restore-failed`: a `spawn` with `restoreFrom` failed while it restored
   * the backup. The host keeps the backup file, and the husk stays `failed`,
   * so a retry needs a new husk ID. Other spawn failures, such as no token
   * to clone, keep their codes.
   */
  code: z.enum([
    "husk-not-found",
    "invalid-state",
    "no-capacity",
    "no-template",
    "restore-failed",
    "timeout",
    "internal",
  ]),
  message: z.string().min(1),
  /**
   * Why the job failed, for the control plane to act on, never to show.
   * `awake-limit`: a `no-capacity` because the host has its planned number of
   * awake husks (#408). Then only a pause of a running husk makes room (#419).
   * A `no-capacity` without a reason is a plain no-capacity.
   */
  reason: z.enum(["awake-limit"]).optional(),
});
export type JobError = z.infer<typeof JobErrorSchema>;

export const JobResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), output: JobOutputSchema }),
  z.strictObject({ ok: z.literal(false), error: JobErrorSchema }),
]);
export type JobResult = z.infer<typeof JobResultSchema>;

/** A job's result. The host agent resends it until the control plane sends `job.ack`. */
export const JobResultMessageSchema = z.strictObject({
  type: z.literal("job.result"),
  jobId: IdSchema,
  result: JobResultSchema,
});
export type JobResultMessage = z.infer<typeof JobResultMessageSchema>;

/** The control plane stored a job's result; the host agent may forget it. */
export const JobAckSchema = z.strictObject({
  type: z.literal("job.ack"),
  jobId: IdSchema,
});
export type JobAck = z.infer<typeof JobAckSchema>;

// Templates of deleted projects (#209)

/** The most project IDs one `templates.prune` holds. */
export const TEMPLATES_PRUNE_MAX_PROJECTS = 10_000;

/**
 * Control plane to host agent: delete the husk templates of these deleted
 * projects. It is a message, not a job, so it has no result and no
 * `job.ack`. The control plane sends it after `register.accepted` with every
 * deleted project, and to each connected host when a project is deleted. The
 * list can be empty.
 *
 * The host agent deletes the templates of the named projects only. It never
 * deletes a template because its project is missing from the list. Sending
 * the same message again does the same thing again, so it is safe to repeat.
 * The host agent logs a failed delete, and the next `templates.prune` tries
 * again.
 */
export const TemplatesPruneSchema = z.strictObject({
  type: z.literal("templates.prune"),
  /** Project UUIDs. */
  deletedProjectIds: z.array(z.uuid()).max(TEMPLATES_PRUNE_MAX_PROJECTS),
});
export type TemplatesPrune = z.infer<typeof TemplatesPruneSchema>;

// Husk state

/** Sent whenever a husk's state changes. `reason` is required for `failed`. */
export const HuskStateReportSchema = z
  .strictObject({
    type: z.literal("husk.state"),
    huskId: HuskIdSchema,
    state: HuskStateSchema,
    reason: z.string().min(1).optional(),
    at: TimestampSchema,
  })
  .refine((report) => report.state !== "failed" || report.reason, {
    message: "a failed husk needs a reason",
    path: ["reason"],
  });
export type HuskStateReport = z.infer<typeof HuskStateReportSchema>;

// Husk services (#79). The in-husk tool `hd-services` runs each entry of the
// repo's `.amp/services.yaml` as a systemd user unit of `husk`, and prints a
// report when the health of a service changes. The host agent forwards each
// report. A husk is untrusted: a report carries no URL, and the control plane
// builds every portal URL itself.

/**
 * A service name, as Amp allows it: lowercase letters, digits, and `-`,
 * starting with a letter or digit, up to 32 characters. It is also a safe
 * part of a systemd unit name.
 */
export const ServiceNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/,
    "expected up to 32 lowercase letters, digits, and -",
  );

/**
 * `stopped`: declared, but its unit does not run. `starting`: the unit is
 * active, and the readiness check has not passed yet. `ready`: the check
 * passed. `unhealthy`: the unit is active, but the check failed three times
 * in a row after `ready`, or did not pass within 60 s. `failed`: systemd
 * stopped the restarts, such as at the start limit.
 */
export const ServiceStateSchema = z.enum([
  "stopped",
  "starting",
  "ready",
  "unhealthy",
  "failed",
]);
export type ServiceState = z.infer<typeof ServiceStateSchema>;

/** One service in a report. */
export const ServiceStatusSchema = z.strictObject({
  name: ServiceNameSchema,
  state: ServiceStateSchema,
  /** The port the service gets in `PORT`, or null if it has none. */
  port: z.int().min(1).max(65535).nullable(),
  restarts: z.int().min(0),
  /** Why the service is not `ready`, such as an exit code, or a warning. */
  message: z.string().max(500).nullable(),
  /** When the service entered `state`. Bounded, because a husk sends it. */
  since: TimestampSchema.max(40),
  /**
   * The service's portal, if its entry declares one. It has no URL: the
   * control plane builds each URL, and the web UI never shows a link from a
   * husk.
   */
  portal: z
    .strictObject({
      title: z.string().min(1).max(200),
      description: z.string().max(1000).optional(),
    })
    .nullable(),
});
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

/**
 * One line of `hd-services watch`. `configError` is set when the file is bad;
 * then the tool changes no unit.
 */
export const ServicesReportSchema = z.strictObject({
  configError: z.string().max(2000).nullable(),
  // The refine is on the array, not the object, because Zod cannot extend
  // an object schema that has a refine.
  services: z
    .array(ServiceStatusSchema)
    .max(50)
    .refine(
      (services) =>
        new Set(services.map((s) => s.name)).size === services.length,
      "expected each service name at most once",
    ),
});
export type ServicesReport = z.infer<typeof ServicesReportSchema>;

/**
 * Host agent to control plane: a husk's services report. Sent when the
 * report changes, and again after `register.accepted`. The control plane
 * accepts it only for a husk on the sending host.
 */
export const HuskServicesReportSchema = ServicesReportSchema.extend({
  type: z.literal("husk.services"),
  huskId: HuskIdSchema,
  at: TimestampSchema,
});
export type HuskServicesReport = z.infer<typeof HuskServicesReportSchema>;

// Stream channels

/** Channel IDs fit in the binary frame header's 4 bytes. */
export const ChannelIdSchema = z.int().min(1).max(0xffffffff);

/**
 * How many bytes each side may send on a channel before the other grants
 * more with `stream.credit`. Each direction starts with this window.
 */
export const STREAM_INITIAL_WINDOW = 256 * 1024;

/** A terminal's width in columns, in a terminal `stream.open` and in `terminal.resize`. */
const TerminalColsSchema = z.int().min(1).max(1000);
/** A terminal's height in rows, in a terminal `stream.open` and in `terminal.resize`. */
const TerminalRowsSchema = z.int().min(1).max(500);

/**
 * Opens a channel to a husk. Only the control plane opens channels, and it
 * picks the channel ID. Either side may send data straight away. Channels do
 * not survive a dropped connection: both sides treat them as closed, and the
 * control plane opens new ones after `register`.
 *
 * A channel ID is never reused on a connection, even after its channel
 * closes, because `stream.close` is not acknowledged and data frames for the
 * old channel may still be in flight. IDs may start again from 1 on a new
 * connection. A host agent that receives an open for an ID already used on
 * the connection closes that ID with `stream.close` and keeps the connection.
 */
export const StreamOpenSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("terminal"),
    channelId: ChannelIdSchema,
    huskId: HuskIdSchema,
    /**
     * The tmux session to attach to, such as `TERMINAL_SESSION`. tmux reads
     * `:` and `.` in a target as window and pane separators, so a session
     * name is only letters, digits, `-`, and `_`.
     */
    session: z
      .string()
      .regex(
        /^[A-Za-z0-9_-]{1,32}$/,
        "expected 1 to 32 letters, digits, - and _",
      ),
    cols: TerminalColsSchema,
    rows: TerminalRowsSchema,
  }),
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("portal"),
    channelId: ChannelIdSchema,
    huskId: HuskIdSchema,
    /** One channel per TCP connection to this port inside the husk. */
    port: z.int().min(1).max(65535),
  }),
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("agent-events"),
    channelId: ChannelIdSchema,
    huskId: HuskIdSchema,
  }),
]);
export type StreamOpen = z.infer<typeof StreamOpenSchema>;
export type StreamKind = StreamOpen["kind"];

/** Either side closes a channel. A host agent refuses an open by closing it with a reason. */
export const StreamCloseSchema = z.strictObject({
  type: z.literal("stream.close"),
  channelId: ChannelIdSchema,
  reason: z.string().min(1).optional(),
});
export type StreamClose = z.infer<typeof StreamCloseSchema>;

/** Lets the other side send `bytes` more on this channel. */
export const StreamCreditSchema = z.strictObject({
  type: z.literal("stream.credit"),
  channelId: ChannelIdSchema,
  bytes: z.int().min(1),
});
export type StreamCredit = z.infer<typeof StreamCreditSchema>;

/**
 * The browser's terminal changed size. Only the control plane sends it, and
 * only for an open `terminal` channel. A host agent ignores a resize for any
 * other channel.
 */
export const TerminalResizeSchema = z.strictObject({
  type: z.literal("terminal.resize"),
  channelId: ChannelIdSchema,
  cols: TerminalColsSchema,
  rows: TerminalRowsSchema,
});
export type TerminalResize = z.infer<typeof TerminalResizeSchema>;

// Tokens for helpers inside a husk, relayed by the host agent. The host agent
// fills in `huskId` itself, so a husk cannot ask for another husk's tokens.
// The husk can name its turn in the relay header `x-hd-turn-id` (#616), and
// the host agent then sends it as `turnId`. The control plane checks that the
// named turn runs in that husk.

/** The `kind: "turn"` request in the body of the relay's `POST /token`. */
export const RelayTurnTokenBodySchema = z.strictObject({
  kind: z.literal("turn"),
});

/** The `kind: "github"` request in the body of the relay's `POST /token`. */
export const RelayGithubTokenBodySchema = GithubTokenRequestSchema.extend({
  kind: z.literal("github"),
});

/**
 * The turn that a token request names (#616): the value of the relay header
 * `x-hd-turn-id`, which the host agent copies here. It never comes from the
 * relay body. Absent when the husk sent no header, as an older husk does.
 * The control plane answers `no-active-turn` when the named turn does not run
 * in the husk. With no `turnId`, a `turn` request is served only while
 * exactly one turn runs in the husk, and a `github` request while any turn of
 * the husk runs.
 */
const TokenRequestTurnIdSchema = IdSchema.optional();

/**
 * In a `build-template` job, the host agent asks for the clone token itself,
 * with the build job's ID in `huskId`. The control plane then answers only
 * `github` with `read` for the project's repo, only while that job runs, and
 * only to the host it sent the job to. It answers other requests for that ID
 * with `repo-not-allowed` or `no-active-turn`. `env.request` has the same
 * rule.
 */
export const TokenRequestSchema = z.strictObject({
  type: z.literal("token.request"),
  /** Unique per connection; matches the response. */
  requestId: IdSchema,
  huskId: IdSchema,
  request: z.discriminatedUnion("kind", [
    /** `apiKeyHelper`: the token of the named turn, or of the current turn. */
    RelayTurnTokenBodySchema.extend({ turnId: TokenRequestTurnIdSchema }),
    /** The git credential helper. Only the project's repos are served. */
    RelayGithubTokenBodySchema.extend({ turnId: TokenRequestTurnIdSchema }),
  ]),
});
export type TokenRequest = z.infer<typeof TokenRequestSchema>;

/**
 * Why the control plane refuses a token request. `project-has-no-repo`
 * (#1032): a GitHub token for a husk of a project with no repo.
 */
export const TokenErrorSchema = z.strictObject({
  code: z.enum([
    "no-active-turn",
    "repo-not-allowed",
    "project-has-no-repo",
    "unavailable",
  ]),
  message: z.string().min(1),
});

export const TokenResponseSchema = z.strictObject({
  type: z.literal("token.response"),
  requestId: IdSchema,
  response: z.union([
    TurnTokenResponseSchema.extend({
      ok: z.literal(true),
      kind: z.literal("turn"),
    }),
    GithubTokenResponseSchema.extend({
      ok: z.literal(true),
      kind: z.literal("github"),
    }),
    z.strictObject({ ok: z.literal(false), error: TokenErrorSchema }),
  ]),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

// Secrets for a husk's environment (#80). Only the host agent sends
// `env.request`, for its own steps. It is not a kind of `token.request`, so
// the relay never forwards it, and code in a husk cannot ask for values.
// Values never travel in a job or a job result: Redis keeps jobs, and the
// control plane resends them.

/**
 * Asks for the entries of a husk's `HUSK_ENV_PATH` file. The host agent sends
 * it in a `spawn` job, after the clone, and in a `wake` job, before the VM
 * starts. The control plane answers only for a husk on the calling host that
 * is not `deleted` or `failed`. It gives the project's secrets and the thread
 * creator's personal secrets, with the personal value for a name in both,
 * and without reserved names.
 *
 * In a `build-template` job, `huskId` holds the build job's ID. Then the
 * control plane answers only while that job runs and only to the host it
 * sent the job to, with the project's secrets and no personal secrets.
 */
export const EnvRequestSchema = z.strictObject({
  type: z.literal("env.request"),
  /** Unique per connection; matches the response. */
  requestId: IdSchema,
  huskId: IdSchema,
});
export type EnvRequest = z.infer<typeof EnvRequestSchema>;

export const EnvErrorSchema = z.strictObject({
  /**
   * `husk-not-found`: no such husk or running build on the calling host, or
   * the husk is `deleted` or `failed`. `unavailable`: the control plane
   * could not read the secrets. The host agent fails the job in both cases.
   */
  code: z.enum(["husk-not-found", "unavailable"]),
  /** Never contains a value. */
  message: z.string().min(1),
});
export type EnvError = z.infer<typeof EnvErrorSchema>;

/**
 * The answer to `env.request`. `entries` has each name at most once, and may
 * be empty. The host agent then writes a file with no entries, so a removed
 * secret leaves the husk.
 */
export const EnvResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("env.response"),
    requestId: IdSchema,
    ok: z.literal(true),
    entries: z
      .array(EnvEntrySchema)
      .refine(
        (entries) =>
          new Set(entries.map((e) => e.name)).size === entries.length,
        "expected each name at most once",
      ),
    /**
     * The husk's portal URL pattern (#162). Null for a template build, and
     * when portals are off.
     */
    portalUrl: PortalUrlPatternSchema.nullable(),
    /** The husk's thread ID (#162), for `AMP_THREAD_ID`. Null for a template build. */
    threadId: IdSchema.nullable(),
  }),
  z.strictObject({
    type: z.literal("env.response"),
    requestId: IdSchema,
    ok: z.literal(false),
    error: EnvErrorSchema,
  }),
]);
export type EnvResponse = z.infer<typeof EnvResponseSchema>;

// MCP calls from a husk (#368). The relay's `POST /mcp` takes one JSON-RPC
// message, and the host agent sends it on unchanged as `husk.mcp`. The host
// agent fills in `huskId` itself, so a husk cannot act as another husk. It
// fills in `turnId` from the relay header `x-hd-turn-id` when the husk sent
// one, and else from the `turn.start` it sent (#592, #616). The control plane
// runs the call as the sender of turn `turnId`, and only while that turn runs
// in the husk.

/**
 * An integration that a turn's sender can use through the gateway (#491 I1
 * A1, #493): Amp, Notion, or Discord. Each one is an MCP server in the husk,
 * `hd-mcp --server <name>`. It is the list of `turn.start`'s `integrations`.
 */
export const IntegrationNameSchema = z.enum(["amp", "notion", "discord"]);
export type IntegrationName = z.infer<typeof IntegrationNameSchema>;

/**
 * The MCP server of one `husk.mcp` call (#493): `hd`, the HD tools, or one
 * `IntegrationName`. Another value fails schema parsing.
 */
export const McpServerNameSchema = z.enum([
  "hd",
  ...IntegrationNameSchema.options,
]);
export type McpServerName = z.infer<typeof McpServerNameSchema>;

/** The server of a call that names no server: the HD tools. */
export const DEFAULT_MCP_SERVER: McpServerName = "hd";

/**
 * One JSON-RPC message from a husk. The host agent sends an unanswered
 * `husk.mcp` again after each `register.accepted`, as it does for
 * `token.request`. A call that starts a thread or sends a message carries an
 * ID that the caller makes, so a repeat does the work only once.
 */
export const HuskMcpSchema = z.strictObject({
  type: z.literal("husk.mcp"),
  /** Unique per connection; matches the result. */
  requestId: IdSchema,
  huskId: HuskIdSchema,
  /**
   * The turn of the call (#592, #616). When the husk sent the relay header
   * `x-hd-turn-id`, it is that value, and `turnIdFrom` is `husk`. Otherwise
   * it is the turn that ran in the husk when the host agent got the call from
   * the relay, which the host agent knows from the `turn.start` it sent, and
   * `turnIdFrom` is `host`. A turn stops being the running turn when the host
   * agent sees its `turn.ended`. When the husk named no turn and no turn runs
   * in the husk, the host agent sends no `husk.mcp`, and answers the relay
   * itself with `no-active-turn` (403). A resend after a reconnect keeps the
   * first `turnId`. The control plane answers `no-active-turn` when `turnId`
   * does not run in the husk, and, for `turnIdFrom: "host"`, also while two
   * or more turns run in the husk.
   */
  turnId: IdSchema,
  /** Where `turnId` came from: the relay header (`husk`) or the host agent (`host`). */
  turnIdFrom: z.enum(["husk", "host"]),
  /**
   * The MCP server that answers the call (#493). Absent means `hd`, so an
   * older host agent's call goes to the HD tools, as before. Read it with
   * `huskMcpServer()`. The host agent copies it from the relay body
   * (`RelayMcpBodySchema`).
   */
  server: McpServerNameSchema.optional(),
  message: JsonRpcCallSchema,
});
export type HuskMcp = z.infer<typeof HuskMcpSchema>;

/** The MCP server of `call`: its `server`, or `hd` if it has none (#493). */
export function huskMcpServer(call: Pick<HuskMcp, "server">): McpServerName {
  return call.server ?? DEFAULT_MCP_SERVER;
}

export const HuskMcpErrorSchema = z.strictObject({
  /**
   * `no-active-turn`: the husk has no running turn, `turnId` does not run
   * in it, `turnIdFrom` is `host` and two or more turns run in it, or the
   * husk is not on the calling host. `unavailable`: the
   * control plane could not run the call.
   * The host agent also answers `unavailable` when it cannot reach the
   * control plane before its timeout. Until then, it keeps the call and sends
   * it again after a reconnect.
   */
  code: z.enum(["no-active-turn", "unavailable"]),
  message: z.string().min(1),
});
export type HuskMcpError = z.infer<typeof HuskMcpErrorSchema>;

/**
 * The answer to `husk.mcp`. A request gets `answer`, the JSON-RPC answer with
 * the request's `id`. A notification gets `accepted: true` and no answer. A
 * tool error or a JSON-RPC error is in `answer`, not in `error`: `error` says
 * only that the call did not run.
 */
export const HuskMcpResultSchema = z.strictObject({
  type: z.literal("husk.mcp.result"),
  requestId: IdSchema,
  response: z.union([
    z.strictObject({ ok: z.literal(true), answer: JsonRpcResponseSchema }),
    z.strictObject({ ok: z.literal(true), accepted: z.literal(true) }),
    z.strictObject({ ok: z.literal(false), error: HuskMcpErrorSchema }),
  ]),
});
export type HuskMcpResult = z.infer<typeof HuskMcpResultSchema>;

// Wakes from a husk (#771, W6). The relay's `POST /wake` takes the body of
// `hd-wake`, and the host agent sends it on as `husk.wake`. The host agent
// fills in `huskId` itself, so a husk cannot wake another husk's threads. A
// wake needs no running turn, so a process that outlives its turn can send
// one.

/**
 * One wake from a process in a husk. The host agent sends an unanswered
 * `husk.wake` again after each `register.accepted`, with the same
 * `requestId` and `wakeId`. The control plane queues at most one wake for
 * each `wakeId`, and answers a repeat as it answered the first.
 */
export const HuskWakeSchema = z.strictObject({
  type: z.literal("husk.wake"),
  /** Unique per connection; matches the result. */
  requestId: IdSchema,
  huskId: HuskIdSchema,
  /** Made by the host agent for each `POST /wake`. */
  wakeId: z.uuid(),
  /**
   * The thread to wake: a subthread of the same husk (`hd-wake --thread`).
   * Null: the husk's own thread.
   */
  threadId: IdSchema.nullable(),
  /** The server cuts it to `WAKE_TEXT_MAX_CHARS` after the header `HUSK_WAKE_HEADER`. */
  text: z.string().min(1).max(HUSK_WAKE_MAX_TEXT),
});
export type HuskWake = z.infer<typeof HuskWakeSchema>;

export const HuskWakeErrorSchema = z.strictObject({
  /**
   * `not-allowed`: `threadId` is not a thread of this husk, or the husk is
   * not on the calling host. `rate-limited`: the husk sent
   * `HUSK_WAKES_PER_HOUR` wakes in the last hour. `dropped`: the thread is
   * deleted, or the hop limit stops the wake. `unavailable`: the control
   * plane could not queue the wake. The host agent also answers
   * `unavailable` when it cannot reach the control plane before its
   * timeout. Until then, it keeps the wake and sends it again after a
   * reconnect. At the timeout, it drops the wake and never sends it after a
   * later reconnect, so that a wake that `hd-wake` reported as failed is not
   * queued, and a retry gives only one wake.
   */
  code: z.enum(["not-allowed", "rate-limited", "dropped", "unavailable"]),
  message: z.string().min(1),
});
export type HuskWakeError = z.infer<typeof HuskWakeErrorSchema>;

/**
 * The answer to `husk.wake`. `turnId` is the queued wake turn. It can be a
 * wake turn that was queued before, which the wake joined (W4).
 */
export const HuskWakeResultSchema = z.strictObject({
  type: z.literal("husk.wake.result"),
  requestId: IdSchema,
  response: z.union([
    z.strictObject({ ok: z.literal(true), turnId: IdSchema }),
    z.strictObject({ ok: z.literal(false), error: HuskWakeErrorSchema }),
  ]),
});
export type HuskWakeResult = z.infer<typeof HuskWakeResultSchema>;

/** Every JSON control message a host agent sends. */
export const HostMessageSchema = z.union([
  RegisterSchema,
  HeartbeatSchema,
  CapacityMessageSchema,
  JobResultMessageSchema,
  HuskStateReportSchema,
  HuskServicesReportSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  TokenRequestSchema,
  EnvRequestSchema,
  HuskMcpSchema,
  HuskWakeSchema,
]);
export type HostMessage = z.infer<typeof HostMessageSchema>;

/** Every JSON control message the control plane sends a host agent. */
export const ControlPlaneMessageSchema = z.union([
  RegisterAcceptedSchema,
  RegisterRejectedSchema,
  HeartbeatSchema,
  JobMessageSchema,
  JobAckSchema,
  TemplatesPruneSchema,
  StreamOpenSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  TerminalResizeSchema,
  TokenResponseSchema,
  EnvResponseSchema,
  HuskMcpResultSchema,
  HuskWakeResultSchema,
]);
export type ControlPlaneMessage = z.infer<typeof ControlPlaneMessageSchema>;
