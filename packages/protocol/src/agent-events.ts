import { z } from "zod";
import { DEFAULT_HARNESS, type Harness, HarnessSchema } from "./harness.ts";
import { IntegrationNameSchema } from "./host-protocol.ts";
import { IdSchema } from "./projects.ts";
import { TRANSCRIPT_EVENTS_MAX, TranscriptEventSchema } from "./transcript.ts";
import { TurnSeedSchema } from "./transcript-seed.ts";

// Claude Code stream-json events, as Claude Code 2.1.337 prints them with
// `--output-format stream-json --verbose`. Only the fields the web UI needs are
// typed. Every object keeps its other fields, and an event or content block
// whose `type` is not listed here passes through as it is, so a Claude Code
// upgrade that adds one cannot break parsing. An event whose `type` is listed
// must match its schema.

/**
 * Matches an object whose `field` is a string other than `known`, keeping
 * every field. Put it last in a union of the known shapes.
 */
function unknownBy(field: string, known: readonly string[]) {
  return z.looseObject({
    [field]: z
      .string()
      .refine((value) => !known.includes(value), `known ${field}`),
  });
}

const TextBlockSchema = z.looseObject({
  type: z.literal("text"),
  text: z.string(),
});
const ThinkingBlockSchema = z.looseObject({
  type: z.literal("thinking"),
  thinking: z.string(),
});
const ToolUseBlockSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});
const ToolResultBlockSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  is_error: z.boolean().optional(),
});

/** One block of a message's content. Unknown block types pass through. */
export const ContentBlockSchema = z.union([
  TextBlockSchema,
  ThinkingBlockSchema,
  ToolUseBlockSchema,
  ToolResultBlockSchema,
  unknownBy("type", ["text", "thinking", "tool_use", "tool_result"]),
]);
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

/** Token counts for one model call, or for a whole turn in `result`. */
export const UsageSchema = z.looseObject({
  input_tokens: z.int().min(0),
  output_tokens: z.int().min(0),
  cache_creation_input_tokens: z.int().min(0).optional(),
  cache_read_input_tokens: z.int().min(0).optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

/** `system/init` starts each Claude Code process and names the session to resume. */
export const SystemInitEventSchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("init"),
  session_id: z.string().min(1),
  model: z.string(),
  claude_code_version: z.string().optional(),
});
const OtherSystemEventSchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.string().refine((value) => value !== "init", "known subtype"),
});

/** One assistant content block per event: `text`, `tool_use`, or `thinking`. */
export const AssistantEventSchema = z.looseObject({
  type: z.literal("assistant"),
  message: z.looseObject({
    id: z.string(),
    model: z.string(),
    content: z.array(ContentBlockSchema),
  }),
  parent_tool_use_id: z.string().nullable(),
});

/** A user message: the replayed prompt, or a `tool_result`. */
export const UserEventSchema = z.looseObject({
  type: z.literal("user"),
  message: z.looseObject({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(ContentBlockSchema)]),
  }),
  parent_tool_use_id: z.string().nullable(),
  isReplay: z.boolean().optional(),
});

/**
 * Ends each turn. A turn that failed in Claude Code also has
 * `subtype: "success"`, so read `is_error`. `usage` covers only this turn;
 * `total_cost_usd` keeps adding up across turns.
 */
export const ResultEventSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  session_id: z.string().min(1),
  result: z.string().optional(),
  usage: UsageSchema,
  terminal_reason: z.string().optional(),
  api_error_status: z.int().nullable().optional(),
});

/** A raw Messages API SSE event, with `--include-partial-messages`. */
export const StreamEventSchema = z.looseObject({
  type: z.literal("stream_event"),
  event: z.looseObject({ type: z.string() }),
});

/** One Claude Code stream-json event. Unknown event types pass through. */
export const ClaudeCodeEventSchema = z.union([
  SystemInitEventSchema,
  OtherSystemEventSchema,
  AssistantEventSchema,
  UserEventSchema,
  ResultEventSchema,
  StreamEventSchema,
  unknownBy("type", ["system", "assistant", "user", "result", "stream_event"]),
]);
export type ClaudeCodeEvent = z.infer<typeof ClaudeCodeEventSchema>;

// Turn messages. They travel as newline-delimited JSON, one message per line,
// on a husk's `agent-events` stream channel: `runner.hello`, `turn.resume`,
// `turn.start`, `turn.stop`, and `turn.ack` from the control plane to the
// agent runner, and `runner.accepts`, `turn.started`, `turn.event`,
// `turn.dropped`, and `turn.ended` back. The
// control plane forwards `turn.started`, `turn.event`, and `turn.ended` to the
// browser, and surfaces `turn.dropped` as a thread notice.
//
// Turn survival across an `hd-server` restart (#305):
//
// - The runner keeps each turn's `turn.ended` until the control plane sends
//   `turn.ack` for it, and remembers every turn ID for the life of the husk.
//   It also stores each turn's `turn.event` lines (each with a 1-based `seq`
//   per turn) on the husk's disk up to `TURN_EVENT_BUFFER_MAX_BYTES` (64 MiB),
//   so events survive both a dropped channel and a runner restart. It writes
//   in this order, waiting for each write to reach the disk: a turn's ID
//   before it starts that turn's Claude Code process, each `turn.event` before
//   it sends it, and a turn's outcome before it sends `turn.ended`. A crash
//   then never leaves a started turn the runner has no record of, so a resent
//   `turn.start` cannot run a turn twice.
// - If a turn's stored events go over the disk cap, the runner drops the oldest
//   events to keep the newest events and the outcome.
// - A turn that was running when the runner's process ended (a husk stop, a
//   crash) ends as `failed` with the reason `RUNNER_RESTARTED_REASON` when the
//   runner starts again; its stored events stay on disk until `turn.ack`. A
//   husk pause is not a stop: it keeps the runner's processes and memory, and
//   a running turn carries on after the wake.
// - A deleted husk takes this memory with it. The control plane fails any
//   turn on it that has no outcome itself, with the reason
//   `HUSK_DELETED_REASON`.
// - When the `agent-events` channel closes, the runner keeps running turns
//   alive for up to `AGENT_EVENTS_DETACH_TIMEOUT_MS` (5 minutes) and keeps
//   writing their events (and outcome, if they finish) to disk. If no new
//   channel opens within that window, the runner stops every running turn and
//   ends it as `failed` with `AGENT_EVENTS_CLOSED_REASON`.
// - On every new `agent-events` channel, the control plane sends
//   `runner.hello` first (#336), then `turn.resume` with each turn it still
//   considers running and the last `turn.event` `seq` it stored for it (0 if
//   none). For each listed turn, the
//   runner replays `turn.started` (if `afterSeq === 0`), any `turn.dropped`
//   gaps and stored `turn.event` lines with `seq > afterSeq`, and `turn.ended`
//   if the turn has already ended, then resumes streaming live events. For any
//   other unacked ended turn, the runner sends `turn.ended` oldest first. Any
//   still-running turn not listed in `turn.resume` is stopped, because the
//   control plane already ended it while away.
// - A runner answers `runner.hello` with `runner.accepts` before it handles
//   the next line, and sends `runner.accepts` at no other time. An older
//   runner ignores `runner.hello` and sends nothing. The control plane counts
//   a runner that sent no `runner.accepts` within `RUNNER_ACCEPTS_TIMEOUT_MS`
//   as one that accepts no optional `turn.start` field, and leaves those
//   fields out (`withAcceptedFields`). A `runner.accepts` that comes later
//   still counts for the next `turn.start`. An older control plane sends no
//   `runner.hello` and no optional field, so it gets no `runner.accepts`.
// - The control plane may resend `turn.start` for a turn whose `turn.started`
//   it has not stored yet. The runner starts a turn ID it has not seen, and
//   answers an unacked ended turn ID with its `turn.ended` again. A running
//   turn ID starts nothing.
// - The control plane drops duplicate `turn.started`, drops any `turn.event`
//   with `seq` at or below its last stored sequence number, stores only the
//   first `turn.ended` for each turn ID, and sends `turn.ack` for every stored
//   outcome. On `turn.ack`, the runner forgets the outcome and deletes the
//   turn's stored events from disk.

/** How long the runner keeps running turns alive with no open `agent-events` channel (5 minutes). */
export const AGENT_EVENTS_DETACH_TIMEOUT_MS = 5 * 60 * 1000;

/** Default maximum bytes on disk for one turn's stored events (64 MiB). */
export const TURN_EVENT_BUFFER_MAX_BYTES = 64 * 1024 * 1024;

/** The `failed` reason for a turn whose `agent-events` channel did not reopen in time. */
export const AGENT_EVENTS_CLOSED_REASON =
  "The connection to the husk dropped and did not reopen in time while the turn was running.";

/** The `failed` reason for a turn that was running when the runner's process ended. */
export const RUNNER_RESTARTED_REASON =
  "The husk stopped or the agent runner restarted while the turn was running.";

/** The `failed` reason the control plane uses for a turn whose husk was deleted. */
export const HUSK_DELETED_REASON =
  "The husk was deleted before the turn finished.";

/** The reason a host agent gives when it closes a husk's channel before a `pause`. */
export const HUSK_PAUSED_REASON = "The husk paused.";

/** The reason a host agent gives when it closes a husk's channel before a `stop`. */
export const HUSK_STOPPED_REASON = "The husk stopped.";

/**
 * A model that a sender can choose for a turn: a Claude Code `--model` alias,
 * which Claude Code resolves to the newest model of that family. The server
 * and the web UI accept only these values too.
 */
export const ModelChoiceSchema = z.enum(["opus", "sonnet", "haiku"]);
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

/**
 * An effort that a sender can choose for a turn: a Claude Code `--effort`
 * level. Claude Code also takes the hidden alias `ultracode`, which sends
 * extra workflow text, so it is not a choice. The server and the web UI
 * accept only these values too.
 */
export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

/**
 * What a harness can do in a husk (#1035, #1062). The runner reports it for
 * each harness in `runner.accepts`, and the control plane and the web use it
 * to hide or turn off what the harness cannot do. It comes from code in the
 * husk, so it is never the base of a credential decision: the model proxy
 * decides with `harnessAllowsSubscription` and the turn token's `harness`.
 *
 * It is `z.object`, not strict, so that a field from a newer runner does not
 * fail to parse; the control plane drops it. `efforts` is a list of strings
 * for the same reason; `runnerHarnesses` keeps only the known levels.
 */
export const HarnessCapabilitiesSchema = z.object({
  /** The harness may use a sender's subscription (OAuth) credential. */
  subscriptionCredential: z.boolean(),
  /** The harness has MCP, so it gets the `hd` tools and the integrations as MCP servers. */
  nativeMcp: z.boolean(),
  /** The harness loads the repo's `.mcp.json` servers. */
  projectMcpJson: z.boolean(),
  /** The harness has in-turn subagents that can work in their own git worktree. */
  worktreeSubagents: z.boolean(),
  /** The harness streams text deltas while the model writes. */
  textDeltas: z.boolean(),
  /** The effort levels that the harness can use. */
  efforts: z.array(z.string().min(1).max(64)).max(16),
});
export type HarnessCapabilities = Omit<
  z.infer<typeof HarnessCapabilitiesSchema>,
  "efforts"
> & { efforts: Effort[] };

/** The capabilities of `claude-code`, and of a runner that reports no `harnesses`. */
export const CLAUDE_CODE_CAPABILITIES: HarnessCapabilities = {
  subscriptionCredential: true,
  nativeMcp: true,
  projectMcpJson: true,
  worktreeSubagents: true,
  textDeltas: true,
  efforts: [...EffortSchema.options],
};

/**
 * The capabilities of each harness (#1068), the one source for the runner
 * and the web. A new thread has no husk yet, so the web cannot read
 * `runner.accepts`. Each harness in the runner takes its `capabilities`
 * from this table, and a runner test checks that they are equal. `null`
 * means that the harness is not offered in the web.
 */
export const HARNESS_CAPABILITIES = {
  "claude-code": CLAUDE_CODE_CAPABILITIES,
  opencode: {
    // Anthropic does not permit a subscription credential in opencode (#1035 Q1).
    subscriptionCredential: false,
    nativeMcp: true,
    projectMcpJson: true,
    worktreeSubagents: false,
    textDeltas: true,
    // opencode has only the Anthropic variants `high` and `max`.
    efforts: ["high", "xhigh", "max"],
  },
  pi: {
    // Anthropic does not permit a subscription credential in pi (#1035 Q1).
    subscriptionCredential: false,
    // pi has no MCP: the agent calls `hd-mcp call` with its bash tool (#1035 Q5 A).
    nativeMcp: false,
    projectMcpJson: false,
    worktreeSubagents: false,
    textDeltas: true,
    // The pi thinking levels. pi 0.73.1 has no level above `xhigh`.
    efforts: ["low", "medium", "high", "xhigh"],
  },
} satisfies Readonly<Record<Harness, HarnessCapabilities | null>>;

/** One harness in `runner.accepts`. */
export const RunnerHarnessSchema = z.object({
  id: z.string().min(1).max(64),
  capabilities: HarnessCapabilitiesSchema,
});
export type RunnerHarness = z.infer<typeof RunnerHarnessSchema>;

/** One turn's replay cursor in `turn.resume`. */
export const TurnCursorSchema = z.strictObject({
  turnId: IdSchema,
  /** Last `turn.event` sequence number stored by the control plane (0 if none). */
  afterSeq: z.int().min(0),
});
export type TurnCursor = z.infer<typeof TurnCursorSchema>;

/**
 * The control plane's first message on each new `agent-events` channel after
 * `runner.hello`.
 * Lists each turn the control plane still considers running on this husk with
 * the last `turn.event` sequence number it stored for it.
 */
export const TurnResumeSchema = z.strictObject({
  type: z.literal("turn.resume"),
  turns: z.array(TurnCursorSchema),
});
export type TurnResume = z.infer<typeof TurnResumeSchema>;

/** Starts a turn, unless the runner has already seen `turnId`. */
export const TurnStartSchema = z.strictObject({
  type: z.literal("turn.start"),
  threadId: IdSchema,
  turnId: IdSchema,
  senderUserId: IdSchema,
  text: z.string().min(1),
  /** The Claude Code session to `--resume`, or null for a thread's first turn. */
  resumeSessionId: z.string().min(1).nullable(),
  /** The model the sender chose, or null for Claude Code's own default. */
  model: ModelChoiceSchema.nullable(),
  /**
   * The effort the sender chose. Absent means Claude Code's own default, and
   * null is not allowed. A message without it still parses, so an older
   * control plane works with a newer runner.
   */
  effort: EffortSchema.optional(),
  /**
   * Not used. The control plane always sends null. The agent runner ignores
   * this field. The turn's `gh` token reaches the husk only through the relay
   * and the `gh` wrapper (#269, #1003). The field stays so that older runners
   * still parse `turn.start`.
   */
  ghToken: z.string().min(1).nullable(),
  /**
   * Tells the control plane, through `runner.accepts`, that the runner sets
   * `HD_TURN_ID` to `turnId` in Claude Code's environment for each turn
   * (#616, #619), so that the helpers in the husk can name their turn in the
   * relay header `x-hd-turn-id`. A runner that accepts it sets `HD_TURN_ID`
   * for every turn, with or without this field. The control plane sends it
   * to every runner that accepts it, and runs a second turn at the same time
   * in a husk only when that husk's runner accepts it (#617).
   */
  turnIdEnv: z.literal(true).optional(),
  /**
   * The integrations that the sender can use in this turn (#491, #493), such
   * as `["notion", "discord"]`: each name at most one time, and never `hd`,
   * because the HD tools are always there. The runner gives Claude Code one
   * MCP server `hd-mcp --server <name>` for each name. Absent means none.
   */
  integrations: z
    .array(IntegrationNameSchema)
    .refine((names) => new Set(names).size === names.length, {
      message: "Each integration may be in the list only one time.",
    })
    .optional(),
  /**
   * The harness that runs the turn (#1062): the harness of the thread.
   * Absent means `claude-code`, so a message from an older control plane
   * still parses (`turnHarness`). The control plane sends it only to a
   * runner that lists `harness` in `turnStartFields`. It must not send a
   * turn whose harness is not `claude-code` to a runner that does not list
   * that harness in `harnesses` of `runner.accepts`
   * (`runnerAcceptsHarness`), because `withAcceptedFields` drops the field
   * for an older runner, which then runs Claude Code.
   */
  harness: HarnessSchema.optional(),
  /**
   * A seed turn (#1061, #1086): the runner rebuilds a new session of the
   * turn's harness from the thread's transcript before it runs the turn
   * (`TurnSeedSchema`, `TRANSCRIPT_ENDPOINT`). Absent means no seed, so a
   * message from an older control plane still parses. The control plane
   * sends it only to a runner that lists `seed` in `turnStartFields`, and
   * must not send a seed turn to a runner that does not list it, because
   * `withAcceptedFields` drops the field and that runner then starts a new
   * session with no context.
   */
  seed: TurnSeedSchema.optional(),
});
export type TurnStart = z.infer<typeof TurnStartSchema>;

/** The harness of a `turn.start`: its `harness`, or `claude-code` if absent. */
export function turnHarness(start: Pick<TurnStart, "harness">): Harness {
  return start.harness ?? DEFAULT_HARNESS;
}

/**
 * Every optional field of `turn.start` (#336). A runner refuses a
 * `turn.start` with a field it does not know, and a husk keeps the runner it
 * was made with. So the control plane sends an optional field only to a
 * runner that listed it in `runner.accepts`. Add each new optional
 * `turn.start` field here.
 */
export const TURN_START_OPTIONAL_FIELDS = [
  "effort",
  "turnIdEnv",
  "integrations",
  "harness",
  "seed",
] as const;
export type TurnStartOptionalField =
  (typeof TURN_START_OPTIONAL_FIELDS)[number];

/**
 * How long the control plane waits for `runner.accepts` after `runner.hello`
 * before it counts the runner as an older one that accepts no optional field.
 */
export const RUNNER_ACCEPTS_TIMEOUT_MS = 5_000;

/**
 * Asks the runner which optional `turn.start` fields it accepts. The control
 * plane sends it first on each new `agent-events` channel, before
 * `turn.resume`. An older runner ignores it, as it ignores every line it
 * cannot parse.
 */
export const RunnerHelloSchema = z.strictObject({
  type: z.literal("runner.hello"),
});
export type RunnerHello = z.infer<typeof RunnerHelloSchema>;

/**
 * The runner's answer to `runner.hello`, before it handles the next line.
 * `turnStartFields` names the optional `turn.start` fields the runner
 * accepts, such as `["effort"]`. It is a list of strings, not of
 * `TurnStartOptionalField`, so a newer runner's report does not fail to
 * parse in an older control plane; the control plane ignores names it does
 * not know. The runner sends it only after `runner.hello`, because an older
 * control plane closes the channel on a line it cannot parse.
 */
export const RunnerAcceptsSchema = z.object({
  type: z.literal("runner.accepts"),
  turnStartFields: z.array(z.string().min(1).max(64)).max(64),
  /**
   * The harnesses that the runner can run, each with its capabilities
   * (#1062). Absent means only `claude-code` with
   * `CLAUDE_CODE_CAPABILITIES`, as from a runner before #1062
   * (`runnerHarnesses`). Each `id` is a string, not a `Harness`, so a newer
   * runner's report does not fail to parse; the control plane ignores an
   * `id` it does not know. Each `id` may be in the list only one time.
   *
   * A control plane before #1062 parsed `runner.accepts` strictly and
   * refuses a report with this field. From #1062 on, `runner.accepts` and
   * each harness in it are `z.object`, not strict: the control plane drops a
   * field that it does not know, so a newer runner can add one.
   */
  harnesses: z
    .array(RunnerHarnessSchema)
    .max(16)
    .refine((list) => new Set(list.map((h) => h.id)).size === list.length, {
      message: "Each harness may be in the list only one time.",
    })
    .optional(),
});
export type RunnerAccepts = z.infer<typeof RunnerAcceptsSchema>;

/**
 * The harnesses of a runner's `runner.accepts` that this control plane
 * knows, with their capabilities. Pass null if the runner sent no
 * `runner.accepts`. A report with no `harnesses` gives only `claude-code`.
 * Each effort that this control plane does not know is left out.
 */
export function runnerHarnesses(
  accepts: Pick<RunnerAccepts, "harnesses"> | null,
): { id: Harness; capabilities: HarnessCapabilities }[] {
  if (!accepts?.harnesses) {
    return [{ id: DEFAULT_HARNESS, capabilities: CLAUDE_CODE_CAPABILITIES }];
  }
  const result: { id: Harness; capabilities: HarnessCapabilities }[] = [];
  for (const entry of accepts.harnesses) {
    const id = HarnessSchema.safeParse(entry.id);
    if (!id.success) continue;
    const efforts = entry.capabilities.efforts.flatMap((effort) => {
      const known = EffortSchema.safeParse(effort);
      return known.success ? [known.data] : [];
    });
    result.push({
      id: id.data,
      capabilities: { ...entry.capabilities, efforts },
    });
  }
  return result;
}

/** True if the runner of `accepts` can run `harness` (see `runnerHarnesses`). */
export function runnerAcceptsHarness(
  accepts: Pick<RunnerAccepts, "harnesses"> | null,
  harness: Harness,
): boolean {
  return runnerHarnesses(accepts).some((entry) => entry.id === harness);
}

/**
 * Removes each optional field from `start` that `accepted` does not name.
 * Pass the `turnStartFields` of the channel's `runner.accepts`, or `[]` if
 * the runner sent none.
 */
export function withAcceptedFields(
  start: TurnStart,
  accepted: readonly string[],
): TurnStart {
  const result = { ...start };
  for (const field of TURN_START_OPTIONAL_FIELDS) {
    if (!accepted.includes(field)) delete result[field];
  }
  return result;
}

const FailedSchema = z.strictObject({
  status: z.literal("failed"),
  reason: z.string().min(1),
});
const CancelledSchema = z.strictObject({ status: z.literal("cancelled") });

/** How a turn ended. */
export const TurnOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed") }),
  FailedSchema,
  CancelledSchema,
]);
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>;

/**
 * Stops a running turn: cancelled by a user, or failed by the control plane,
 * such as when the sender's Anthropic credential is rejected. The runner stops
 * that turn's Claude Code process and ends the turn with this outcome.
 */
export const TurnStopSchema = z.strictObject({
  type: z.literal("turn.stop"),
  turnId: IdSchema,
  outcome: z.discriminatedUnion("status", [FailedSchema, CancelledSchema]),
});
export type TurnStop = z.infer<typeof TurnStopSchema>;

/** The control plane stored a turn's outcome; the runner may forget it. */
export const TurnAckSchema = z.strictObject({
  type: z.literal("turn.ack"),
  turnId: IdSchema,
});
export type TurnAck = z.infer<typeof TurnAckSchema>;

export const TurnStartedSchema = z.strictObject({
  type: z.literal("turn.started"),
  turnId: IdSchema,
  threadId: IdSchema,
  senderUserId: IdSchema,
});
export type TurnStarted = z.infer<typeof TurnStartedSchema>;

/**
 * One harness line of a turn. `seq` counts the lines of one turn from 1.
 * It has one of two shapes (#1060, #1082):
 *
 * - `event`: one Claude Code event, unchanged (`ClaudeCodeTurnEventSchema`).
 *   A runner before `PROTOCOL_VERSION` 23 sends only this shape, and a husk
 *   keeps the runner it was made with. Read it through `fromClaudeCode()`.
 * - `events`: the `TranscriptEvent` list of one harness line, 1 to
 *   `TRANSCRIPT_EVENTS_MAX` (`TranscriptTurnEventSchema`). One line can give
 *   more than one event, such as a Claude Code `user` line with 2
 *   `tool_result` blocks. One `seq` stays one harness line, so the replay,
 *   `turn.dropped`, and `afterSeq` rules do not change.
 *
 * Use `turnTranscript()` (in `transcript-claude-code.ts`) to read both shapes as `TranscriptEvent`.
 */
export const ClaudeCodeTurnEventSchema = z.strictObject({
  type: z.literal("turn.event"),
  turnId: IdSchema,
  /** Per-turn sequence number, from 1. Optional only for events stored before protocol v11. */
  seq: z.int().min(1).optional(),
  event: ClaudeCodeEventSchema,
});
export type ClaudeCodeTurnEvent = z.infer<typeof ClaudeCodeTurnEventSchema>;

/** A `turn.event` with the neutral transcript events of one harness line. */
export const TranscriptTurnEventSchema = z.strictObject({
  type: z.literal("turn.event"),
  turnId: IdSchema,
  /** Per-turn sequence number, from 1. */
  seq: z.int().min(1).optional(),
  events: z.array(TranscriptEventSchema).min(1).max(TRANSCRIPT_EVENTS_MAX),
});
export type TranscriptTurnEvent = z.infer<typeof TranscriptTurnEventSchema>;

/** One `turn.event` of either shape. */
export const TurnEventSchema = z.union([
  ClaudeCodeTurnEventSchema,
  TranscriptTurnEventSchema,
]);
export type TurnEvent = z.infer<typeof TurnEventSchema>;

/** A `turn.event` as the runner sends it on `agent-events`: `seq` is required. */
export const RunnerTurnEventSchema = z.union([
  ClaudeCodeTurnEventSchema.extend({ seq: z.int().min(1) }),
  TranscriptTurnEventSchema.extend({ seq: z.int().min(1) }),
]);
export type RunnerTurnEvent = z.infer<typeof RunnerTurnEventSchema>;

/**
 * Sent by the runner on replay when events after the control plane's `afterSeq`
 * were dropped to stay under the disk size cap.
 */
export const TurnDroppedSchema = z.strictObject({
  type: z.literal("turn.dropped"),
  turnId: IdSchema,
  /** How many events in `[afterSeq + 1, throughSeq]` were lost. */
  dropped: z.int().min(1),
  /** Sequence number right before the gap (0 if event 1 was lost). */
  afterSeq: z.int().min(0),
  /** Last sequence number lost in this gap. */
  throughSeq: z.int().min(1),
});
export type TurnDropped = z.infer<typeof TurnDroppedSchema>;

export const TurnEndedSchema = z.strictObject({
  type: z.literal("turn.ended"),
  turnId: IdSchema,
  outcome: TurnOutcomeSchema,
});
export type TurnEnded = z.infer<typeof TurnEndedSchema>;

/** What the control plane sends the agent runner. */
export const AgentRunnerInputSchema = z.discriminatedUnion("type", [
  RunnerHelloSchema,
  TurnResumeSchema,
  TurnStartSchema,
  TurnStopSchema,
  TurnAckSchema,
]);
export type AgentRunnerInput = z.infer<typeof AgentRunnerInputSchema>;

/** The turn messages the agent runner sends to the control plane on `agent-events`. */
export const AgentRunnerOutputSchema = z.union([
  TurnStartedSchema,
  RunnerTurnEventSchema,
  TurnDroppedSchema,
  TurnEndedSchema,
]);
export type AgentRunnerOutput = z.infer<typeof AgentRunnerOutputSchema>;

/**
 * Every line the agent runner sends on `agent-events`: a turn message, or
 * `runner.accepts` in answer to `runner.hello`.
 */
export const AgentRunnerOutputLineSchema = z.union([
  ...AgentRunnerOutputSchema.options,
  RunnerAcceptsSchema,
]);
export type AgentRunnerOutputLine = z.infer<typeof AgentRunnerOutputLineSchema>;

/** What the control plane stores and forwards to browsers. */
export const AgentEventSchema = z.union([
  TurnStartedSchema,
  TurnEventSchema,
  TurnEndedSchema,
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;
