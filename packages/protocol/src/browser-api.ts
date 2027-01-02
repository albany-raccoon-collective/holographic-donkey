import { z } from "zod";
import {
  AgentEventSchema,
  EffortSchema,
  ModelChoiceSchema,
} from "./agent-events.ts";
import { HarnessSchema } from "./harness.ts";
import {
  HuskStateSchema,
  InstanceKindSchema,
  ServicesReportSchema,
} from "./host-protocol.ts";
import { IdSchema, TimestampSchema } from "./projects.ts";
import {
  PendingWakeupSchema,
  ThreadSubscriptionSchema,
  WakeTurnSourceSchema,
} from "./wakes.ts";

// The browser ↔ control plane API, stage 1 (#38): the thread stream, threads,
// turns, and the thread terminal frames. `apps/server/API.md` describes each
// shape. The server builds these objects and checks them at compile time
// only; its tests parse them with these schemas. The response schemas are
// strict. The web UI builds loose parsers from them, so that a newer server
// can add a field.

/** A user, as the API shows it. */
export const UserSchema = z.strictObject({
  id: IdSchema,
  username: z.string(),
  displayName: z.string(),
  isAdmin: z.boolean(),
});
export type User = z.infer<typeof UserSchema>;

/**
 * The tokens billed to a turn's sender. `UsageSchema` in `agent-events.ts` is
 * the usage of one Claude Code message, a different object.
 */
export const TurnUsageSchema = z.strictObject({
  inputTokens: z.int().min(0),
  outputTokens: z.int().min(0),
  cacheCreationInputTokens: z.int().min(0),
  cacheReadInputTokens: z.int().min(0),
});
export type TurnUsage = z.infer<typeof TurnUsageSchema>;

/**
 * The start of each MCP token value (#509). The server makes each value with
 * it. A token name never contains it, so that a name never holds a value
 * (#939).
 */
export const MCP_TOKEN_PREFIX = "hd_mcp_";

/**
 * The name of an MCP token, as its owner gave it: 1 to 64 characters after
 * trim, with no `MCP_TOKEN_PREFIX` in it (#939). The name is never the token
 * value.
 */
export const McpTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((name) => !name.includes(MCP_TOKEN_PREFIX), {
    message: `A token name cannot contain "${MCP_TOKEN_PREFIX}".`,
  });

/**
 * The path that a person's turn came in on (#939). The server sets it from
 * the auth of the request, so a caller cannot set it. `web`: a browser
 * session of the sender. `mcp`: an MCP token of the sender, with its ID and
 * name, never its value. A turn with an MCP token can come from an agent
 * that uses the sender's token.
 */
export const PersonTurnSourceSchema = z.discriminatedUnion("via", [
  z.strictObject({
    kind: z.literal("person"),
    via: z.literal("web"),
  }),
  z.strictObject({
    kind: z.literal("person"),
    via: z.literal("mcp"),
    tokenId: IdSchema,
    tokenName: McpTokenNameSchema,
  }),
]);
export type PersonTurnSource = z.infer<typeof PersonTurnSourceSchema>;

/**
 * Who wrote a turn's text (#579, #370). `person` is the sender, on a path
 * that is not known: a turn from before #939. An object with `kind: "person"`
 * is the sender, with the path in `via` (#939). `github` is
 * the server, from GitHub events of the sender's subscription. `agent` is
 * the agent of another thread's turn, in a husk call as that turn's sender.
 * The reader can be outside the source thread. `peer` is a Claude Code
 * session outside HD, with its peer token, and the sender is the peer's
 * owner (#675). `inReplyTo` is the `to-peer` message that it answers.
 * `wake` is the server, from a wake of the thread (#771): `wake` in it says
 * which kind, as `wakes.ts` describes.
 */
export const TurnSourceSchema = z.union([
  z.literal("person"),
  PersonTurnSourceSchema,
  z.literal("github"),
  z.strictObject({
    kind: z.literal("agent"),
    threadId: IdSchema,
    turnId: IdSchema,
  }),
  z.strictObject({
    kind: z.literal("peer"),
    peerId: IdSchema,
    inReplyTo: IdSchema.nullable(),
  }),
  WakeTurnSourceSchema,
]);
export type TurnSource = z.infer<typeof TurnSourceSchema>;

export const TurnStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

/**
 * Why a queued turn has not started. `husk`: another turn runs in the same
 * husk, as when a subthread shares its husk (#611).
 */
export const TurnWaitingSchema = z.enum(["cap", "room", "template", "husk"]);
export type TurnWaiting = z.infer<typeof TurnWaitingSchema>;

/** The API's `Turn`. */
export const TurnSchema = z.strictObject({
  id: IdSchema,
  threadId: IdSchema,
  senderUserId: IdSchema,
  text: z.string(),
  source: TurnSourceSchema,
  /** The message's hop count (#371): 0 from a person or GitHub events, else the sending turn's count plus 1. A wake turn has the count of the turn that caused it plus 1 (#771). */
  hopCount: z.int().min(0),
  /** The model the turn runs with. Null is Claude Code's own default. */
  model: ModelChoiceSchema.nullable(),
  /** The effort the turn runs with. Null is Claude Code's own default. */
  effort: EffortSchema.nullable(),
  status: TurnStatusSchema,
  reason: z.string().nullable(),
  /** Why a queued turn waits. Null when the turn is not queued. */
  waiting: TurnWaitingSchema.nullable(),
  createdAt: TimestampSchema,
  startedAt: TimestampSchema.nullable(),
  endedAt: TimestampSchema.nullable(),
  /** Billed to `senderUserId`. */
  usage: TurnUsageSchema,
});
export type Turn = z.infer<typeof TurnSchema>;

/**
 * A husk's state in the API: the host agent's states, `pending`, which
 * API.md lists but the server never sends (#624 decides if it goes), and
 * `deleting` (#780): a Delete husk runs in the background. When it ends, the
 * state is `deleted`, or the husk's state again if a job failed.
 */
export const HuskViewStateSchema = z.enum([
  "pending",
  "deleting",
  ...HuskStateSchema.options,
]);
export type HuskViewState = z.infer<typeof HuskViewStateSchema>;

/** The thread's newest husk, as `Thread.husk` shows it. */
export const HuskViewSchema = z
  .strictObject({
    state: HuskViewStateSchema,
    /** The later of the last agent work and the last interaction. */
    lastUsedAt: TimestampSchema,
    /** When a paused husk stops, if nobody uses it first. */
    stopsAt: TimestampSchema.nullable(),
    /** When a paused or stopped husk is deleted, if nobody uses it first. */
    deletesAt: TimestampSchema.nullable(),
    /** False: the husk could not restore the thread's earlier husk. */
    restored: z.boolean().nullable(),
    /**
     * The instance kind of the host of the husk (#56 D8): `vm`, or `container`,
     * which shares the host's kernel with the other husks there. Always sent.
     */
    kind: InstanceKindSchema,
    /**
     * True if the husk's host is connected to the control plane now, and false
     * if it is offline: not connected (#761). This is information only. An
     * older server does not send it, and then the status is not known.
     * The view never names the host or gives its address.
     */
    hostOnline: z.boolean().optional(),
    /**
     * Only where `hostOnline` is: since when the host is offline, or null if it
     * is online. The time is the earliest the server knows: the disconnect, or
     * the server's start if the host was not connected then. It can be null
     * also while the host is offline, if the server does not know the time.
     */
    hostOfflineSince: TimestampSchema.nullable().optional(),
  })
  .refine(
    (husk) =>
      (husk.hostOnline === undefined) === (husk.hostOfflineSince === undefined),
    {
      message: "hostOnline and hostOfflineSince come together",
      path: ["hostOfflineSince"],
    },
  )
  .refine(
    (husk) => husk.hostOnline !== true || husk.hostOfflineSince === null,
    {
      message: "An online host has no hostOfflineSince",
      path: ["hostOfflineSince"],
    },
  );
export type HuskView = z.infer<typeof HuskViewSchema>;

/**
 * The `ThreadNotice.kind` of a Delete husk that failed in the background
 * (#780). The message gives the reason. The husk stays.
 */
export const HUSK_DELETE_FAILED_KIND = "husk-delete-failed";

/** One line the server posted in a thread. */
export const ThreadNoticeSchema = z.strictObject({
  message: z.string(),
  /** Such as `secrets-too-large` (#111), or null for a plain notice. Always sent. */
  kind: z.string().nullable(),
  at: TimestampSchema,
});
export type ThreadNotice = z.infer<typeof ThreadNoticeSchema>;

/**
 * A thread's kind (#611). A `thread` has its own husk. A `subthread` has no
 * husk of its own: it shares the husk of `huskThreadId`.
 */
export const ThreadKindSchema = z.enum(["thread", "subthread"]);
export type ThreadKind = z.infer<typeof ThreadKindSchema>;

/**
 * Who can use a thread (#718).
 * - `private`: only its members.
 * - `public-read`: each user of the install can read the thread, its history,
 *   its events, and its stream. Every write needs a member.
 * - `public-read-write`: each user of the install can do what a member can
 *   do. A user who sends a message or starts a turn becomes a member then.
 *   Only the creator removes members, deletes the thread or its husk, and
 *   changes the visibility.
 *
 * A deleted thread is readable only by its members at the delete, also when
 * it was public (#717). A subthread takes the visibility of the thread that
 * owns it, and cannot be more public than its owner.
 */
export const ThreadVisibilitySchema = z.enum([
  "private",
  "public-read",
  "public-read-write",
]);
export type ThreadVisibility = z.infer<typeof ThreadVisibilitySchema>;

/**
 * The API's `Thread`. A `subthread` has a `huskThreadId` and a
 * `parentThreadId`, and a `thread` has no `huskThreadId`.
 */
export const ThreadSchema = z
  .strictObject({
    id: IdSchema,
    projectId: IdSchema,
    /** The project's repo, or null for a project with no repo (#1032). */
    repo: z.string().nullable(),
    /**
     * The name of the thread's project, or null for a project with no name
     * (#1077). A project with no repo always has a name.
     */
    projectName: z.string().nullable(),
    title: z.string(),
    /**
     * The thread's page in the HD web UI (#1135): `<WEB_ORIGIN>/threads/<id>`.
     * An MCP client, such as a husk agent, can give it as a link. The page
     * still checks access. Optional, so a view from a server before #1135
     * still parses.
     */
    url: z.url().optional(),
    /**
     * The harness that runs the thread's turns (#1062). It changes only
     * between turns, with `PATCH /api/threads/:id/harness` or the MCP tool
     * `set_thread_harness` (#1131). Absent parses as `claude-code`, so a view
     * from a server before #1062 still parses.
     */
    harness: HarnessSchema.default("claude-code"),
    creatorUserId: IdSchema,
    /**
     * The thread whose agent started this thread in a husk call (#370), or null
     * for a thread that a person started. The reader can be outside it.
     */
    parentThreadId: IdSchema.nullable(),
    /** The distance to the farthest ancestor (#371): 0 for a thread that a person started. No cap. */
    depth: z.int().min(0),
    /** `thread`, or `subthread` (#611). `parentThreadId` and `depth` keep their meaning for both kinds, but a subthread always has a parent. */
    kind: ThreadKindSchema,
    /**
     * For a subthread, the thread that owns the husk that the subthread shares
     * (#611). Null for a thread.
     */
    huskThreadId: IdSchema.nullable(),
    members: z.array(UserSchema),
    /**
     * Null for a thread with no husk, so it has no host status either (#761).
     * A subthread shows the husk that it shares.
     */
    husk: HuskViewSchema.nullable(),
    /** The running turn. */
    activeTurnId: IdSchema.nullable(),
    /** True if a turn is queued (#460). */
    turnQueued: z.boolean(),
    /** When a member archived the thread, or null (#460). */
    archivedAt: TimestampSchema.nullable(),
    /**
     * When the creator deleted the thread, or null (#717). Only its members at
     * the time of the delete can read a deleted thread, and it is read-only.
     */
    deletedAt: TimestampSchema.nullable(),
    /**
     * Who can use the thread (#718). Always sent. A subthread has the
     * visibility of the thread that owns it.
     */
    visibility: ThreadVisibilitySchema,
    /**
     * True if the user who asks is a member of the thread. False only when the
     * user reads a public thread that the user is not a member of (#718).
     */
    member: z.boolean(),
    /**
     * Set while a failed restore blocks the thread (#132). `message` is the
     * host's error, at most 500 characters. Start fresh clears it, and so
     * does Retry restore (#738).
     */
    restoreFailed: z
      .strictObject({ message: z.string(), at: TimestampSchema })
      .nullable(),
    /** The last 50 lines the server posted in the thread, oldest first. */
    notices: z.array(ThreadNoticeSchema),
    /**
     * Only in `GET /api/threads` and `list_threads`, for the user who asks: no
     * turn is queued or running, and the newest turn ended after the user last
     * opened the thread.
     */
    yourTurn: z.boolean().optional(),
    /**
     * Only in `GET /api/threads`, for the user who asks (#784): true if this
     * user pinned the thread. A pin is per user, and no other user sees it.
     */
    pinned: z.boolean().optional(),
    /**
     * Only where `pinned` is: when this user pinned the thread, or null if
     * `pinned` is false. The Pinned section shows the newest pin first.
     */
    pinnedAt: TimestampSchema.nullable().optional(),
    /**
     * Only in a read of one thread (`GET /api/threads/:id`, the stream's
     * `thread` frame, and `get_thread`): the thread's pending wakeups,
     * soonest first (#771).
     */
    pendingWakeups: z.array(PendingWakeupSchema).optional(),
    /**
     * Only where `pendingWakeups` is: the active subscriptions in which this
     * thread is the notify thread, oldest first (#771).
     */
    threadSubscriptions: z.array(ThreadSubscriptionSchema).optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .refine(
    (thread) =>
      (thread.kind === "subthread") === (thread.huskThreadId !== null),
    {
      message: "A subthread has a huskThreadId, and a thread has none",
      path: ["huskThreadId"],
    },
  )
  .refine(
    (thread) => thread.kind !== "subthread" || thread.parentThreadId !== null,
    {
      message: "A subthread has a parentThreadId",
      path: ["parentThreadId"],
    },
  );
export type Thread = z.infer<typeof ThreadSchema>;

/**
 * The latest services report of a thread's husk (#79 D8). Every string in it
 * comes from the husk, which is untrusted.
 */
export const ServicesViewSchema = ServicesReportSchema.extend({
  /** When the server received the report. */
  updatedAt: TimestampSchema,
});
export type ServicesView = z.infer<typeof ServicesViewSchema>;

/** One text frame on the thread stream WebSocket. */
export const StreamFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("agent-event"),
    seq: z.int().min(1),
    event: AgentEventSchema,
  }),
  z.strictObject({ type: z.literal("turn"), turn: TurnSchema }),
  z.strictObject({ type: z.literal("thread"), thread: ThreadSchema }),
  z.strictObject({
    type: z.literal("services"),
    /** Null: the husk sent no report yet, or it stopped, was deleted, or failed. */
    services: ServicesViewSchema.nullable(),
  }),
]);
export type StreamFrame = z.infer<typeof StreamFrameSchema>;

/** Why a thread terminal waits for the husk. */
export const TerminalWaitReasonSchema = z.enum([
  "start",
  "wake",
  "cap",
  "room",
  "template",
]);
export type TerminalWaitReason = z.infer<typeof TerminalWaitReasonSchema>;

/** One text frame from the server on the thread terminal WebSocket. */
export const TerminalServerFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("waiting"),
    reason: TerminalWaitReasonSchema,
  }),
  z.strictObject({ type: z.literal("ready") }),
]);
export type TerminalServerFrame = z.infer<typeof TerminalServerFrameSchema>;

// Request bodies of the thread routes. They are `z.object`, not strict: the
// server drops a field it does not know, as it did before #38.

/** A thread title: `POST /api/threads`, `PATCH /api/threads/:id`, and `start_thread`. */
export const ThreadTitleSchema = z.string().trim().min(1).max(200);

/** A username: 2 to 32 letters, digits, `-`, and `_`, in lowercase after the check. */
export const UsernameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{1,31}$/i, "Use 2 to 32 letters, digits, - or _.")
  .transform((name) => name.toLowerCase());

/** `POST /api/threads`. */
export const CreateThreadRequestSchema = z.object({
  projectId: IdSchema,
  title: ThreadTitleSchema.optional(),
  /**
   * The harness of the new thread (#1062). Absent parses as `claude-code`.
   * An `opencode` or `pi` thread needs the creator's Anthropic API key: the
   * server refuses it with 409 `harness-needs-api-key`.
   */
  harness: HarnessSchema.default("claude-code"),
});
export type CreateThreadRequest = z.input<typeof CreateThreadRequestSchema>;

/** `PATCH /api/threads/:id`. */
export const RenameThreadRequestSchema = z.object({
  title: ThreadTitleSchema,
});
export type RenameThreadRequest = z.input<typeof RenameThreadRequestSchema>;

/**
 * `PATCH /api/threads/:id/visibility` (#718). Only the creator can change it,
 * and it needs reauth. A deleted thread gives 409 `thread-deleted`. A
 * subthread gives 409, because it takes its owner's visibility. A change on
 * an owner thread applies to its subthreads.
 */
export const SetThreadVisibilityRequestSchema = z.object({
  visibility: ThreadVisibilitySchema,
});
export type SetThreadVisibilityRequest = z.input<
  typeof SetThreadVisibilityRequestSchema
>;

/**
 * `PATCH /api/threads/:id/harness` (#1131, #1061 Q4 A): change the harness of
 * a thread between turns. Any sender of the thread can change it. With
 * `dryRun: true`, nothing changes: the web calls this first, to show the
 * estimate before the change. Absent `dryRun` parses as false.
 *
 * The errors: 409 `turn-active` when a turn of the thread is queued or
 * running, and 409 `harness-needs-api-key` when the harness is `opencode` or
 * `pi` and the caller has no Anthropic API key.
 */
export const SetThreadHarnessRequestSchema = z.object({
  harness: HarnessSchema,
  dryRun: z.boolean().default(false),
});
export type SetThreadHarnessRequest = z.input<
  typeof SetThreadHarnessRequestSchema
>;

/**
 * The cost of the first turn after a harness change (#1061 Q4 A): the new
 * harness reads the transcript again. `inputTokens` is the prompt tokens
 * (input, cache write, and cache read) of the last model call of the
 * thread's last turn with usage. It is null when no turn has usage.
 * `billedToUserId` is the caller, who sends the next turn.
 */
export const SwitchCostEstimateSchema = z.strictObject({
  inputTokens: z.int().min(0).nullable(),
  billedToUserId: IdSchema,
});
export type SwitchCostEstimate = z.infer<typeof SwitchCostEstimateSchema>;

/**
 * The response of `PATCH /api/threads/:id/harness` (#1131). `changed` is
 * false for a `dryRun`, and for a change to the harness that the thread
 * already has (also 200). With `changed: false`, `thread` is the thread as it
 * is.
 */
export const SetThreadHarnessResponseSchema = z.strictObject({
  thread: ThreadSchema,
  estimate: SwitchCostEstimateSchema,
  changed: z.boolean(),
});
export type SetThreadHarnessResponse = z.infer<
  typeof SetThreadHarnessResponseSchema
>;

/**
 * The input of the MCP tool `set_thread_harness` (#1131): the thread and the
 * fields of `SetThreadHarnessRequestSchema`. It has the errors of the route.
 */
export const SetThreadHarnessToolInputSchema = z.object({
  threadId: IdSchema,
  ...SetThreadHarnessRequestSchema.shape,
});
export type SetThreadHarnessToolInput = z.input<
  typeof SetThreadHarnessToolInputSchema
>;

/** The result of the MCP tool `set_thread_harness` (#1131): as the route's answer. */
export const SetThreadHarnessToolResultSchema = SetThreadHarnessResponseSchema;
export type SetThreadHarnessToolResult = SetThreadHarnessResponse;

/**
 * The most threads that one user can pin (#784). A pin of a thread that is
 * deleted, or that the user can no longer read, does not count.
 */
export const MAX_PINS = 20;

/**
 * The status of `PUT /api/threads/:id/pin` and `DELETE /api/threads/:id/pin`
 * (#784). Neither has a body, in the request or in the response.
 */
export const PIN_THREAD_STATUS = 204;

/** `POST /api/threads/:id/members`. */
export const AddMemberRequestSchema = z.object({ username: UsernameSchema });
export type AddMemberRequest = z.input<typeof AddMemberRequestSchema>;

/**
 * `POST /api/threads/:id/messages`. The MCP tools `start_thread` and
 * `send_message` use the same fields. Without `model` or `effort`, the turn
 * uses the sender's defaults.
 */
export const SendMessageRequestSchema = z.object({
  turnId: z.uuid(),
  text: z.string().min(1).max(100_000),
  model: ModelChoiceSchema.nullable().optional(),
  effort: EffortSchema.nullable().optional(),
});
export type SendMessageRequest = z.input<typeof SendMessageRequestSchema>;

/**
 * The input of the MCP tool `start_subthread` (#613, #788): the fields of
 * `SendMessageRequestSchema`, a title, and the parent thread. A husk call
 * can omit `parentThreadId`: the parent is then the calling thread. A call
 * to `/mcp` must give it: the server refuses the call without it.
 */
export const StartSubthreadToolInputSchema = z.object({
  parentThreadId: IdSchema.optional(),
  title: ThreadTitleSchema.optional(),
  ...SendMessageRequestSchema.shape,
});
export type StartSubthreadToolInput = z.input<
  typeof StartSubthreadToolInputSchema
>;

/**
 * A boolean in a query string: `true` or `false`, and false when absent. Any
 * other text is an error, so that a typo does not show the wrong list.
 */
const QueryBooleanSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true")
  .default(false);

/**
 * The query of `GET /api/threads` (#717), from `Object.fromEntries` of the
 * URL's search params. `deleted=true` lists only the deleted threads that the
 * user was a member of at the delete. The default lists no deleted thread.
 * `public=true` lists only the public threads (`public-read` or
 * `public-read-write`) that the user is not a member of (#718). The default
 * lists only the threads that the user is a member of. A deleted thread is
 * never in the public list. `deleted=true` and `public=true` together give
 * 400 `invalid-request`.
 */
export const ListThreadsQuerySchema = z.object({
  deleted: QueryBooleanSchema,
  public: QueryBooleanSchema,
});
export type ListThreadsQuery = z.output<typeof ListThreadsQuerySchema>;

/**
 * The input of the MCP tool `list_threads`. `archived: true` lists only the
 * archived threads, and the default only the threads that are not archived.
 * `deleted: true` lists only the deleted threads, archived or not, and
 * `archived` then has no effect. The default lists no deleted thread (#717).
 * `public: true` lists only the public threads (`public-read` or
 * `public-read-write`) that the sender is not a member of (#718), and the
 * default only the threads that the sender is a member of. `deleted: true`
 * and `public: true` together give an error, as the 400 of `GET /api/threads`.
 */
export const ListThreadsToolInputSchema = z.object({
  archived: z.boolean().default(false),
  deleted: z.boolean().default(false),
  public: z.boolean().default(false),
  offset: z.int().min(0).default(0),
});
export type ListThreadsToolInput = z.input<typeof ListThreadsToolInputSchema>;

/**
 * `POST /api/threads/:id/undelete` (#717): an empty body. Only the creator
 * can undelete. The thread comes back with no husk, and its next message
 * starts a fresh husk from the default branch.
 */
export const UndeleteThreadRequestSchema = z.object({});
export type UndeleteThreadRequest = z.input<typeof UndeleteThreadRequestSchema>;

/** The status of a successful undelete. The response has no body. */
export const UNDELETE_THREAD_STATUS = 204;

/**
 * `POST /api/threads/:id/delete-husk` (#671, #780): an empty body. Only the
 * creator can delete the husk. The server checks the request, starts the
 * delete in the background, and answers `DELETE_HUSK_STATUS` with the thread
 * at once. While the delete runs, `thread.husk.state` is `deleting`. A second
 * request while a delete runs gets the same answer and starts nothing more.
 * A thread with no husk to delete gets the same answer, and nothing changes.
 */
export const DeleteHuskRequestSchema = z.object({});
export type DeleteHuskRequest = z.input<typeof DeleteHuskRequestSchema>;

/** The status of an accepted Delete husk (#780). */
export const DELETE_HUSK_STATUS = 202;

/** The body of an accepted Delete husk (#780). */
export const DeleteHuskResponseSchema = z.strictObject({
  thread: ThreadSchema,
});
export type DeleteHuskResponse = z.infer<typeof DeleteHuskResponseSchema>;

/**
 * The result of the MCP tool `delete_husk` (#780). `started` is true when a
 * delete runs, also one that an earlier call started, and false when the
 * thread had no husk to delete. Read the end with `get_thread`.
 */
export const DeleteHuskToolResultSchema = z.strictObject({
  started: z.boolean(),
});
export type DeleteHuskToolResult = z.infer<typeof DeleteHuskToolResultSchema>;

/**
 * `POST /api/threads/:id/retry-restore` (#738): an empty body. Any member can
 * retry. The server answers 409 `not-blocked` if `restoreFailed` is null.
 * Otherwise it clears `restoreFailed` and keeps the backup. The next message
 * spawns a husk that restores the backup again. If that restore fails, the
 * thread is blocked again. The response is a 204 with no body.
 */
export const RetryRestoreRequestSchema = z.object({});
export type RetryRestoreRequest = z.input<typeof RetryRestoreRequestSchema>;

/** `POST /api/threads/:id/turns/:turnId/send-now` (#474). */
export const SendNowRequestSchema = z.object({
  runningTurnId: z.string().nullable(),
});
export type SendNowRequest = z.input<typeof SendNowRequestSchema>;
