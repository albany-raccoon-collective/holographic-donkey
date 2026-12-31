import { z } from "zod";
import { GithubEventKindSchema } from "./browser-api-projects.ts";

// The kinds of the event log (#1036, part 1: #1043). This module has only
// the names, so that `wakes.ts` can use them with no import cycle. The
// events, `wait_events`, and `subscribe_discord` are in `events.ts`.

/**
 * The kinds of the HD events that the control plane writes to the event log
 * (#1036). Each source writes its event in the transaction of the change.
 * - `turn.started`: a turn of a thread started.
 * - `turn.ended`: a turn of a thread ended (completed, failed, or cancelled).
 * - `turn.waiting`: a queued turn started to wait, with the reason
 *   (`TurnWaiting`: `cap`, `room`, `template`, or `husk`).
 * - `subthread.created`: a thread got a new subthread.
 * - `husk.state`: the husk of a thread got a new state.
 * - `thread.notice`: a thread got a notice, such as `husk-delete-failed`.
 * - `subscription.ended`: a subscription of a thread ended. It is the last
 *   event of that subscription, so that the subscriber knows.
 */
export const HdEventKindSchema = z.enum([
  "turn.started",
  "turn.ended",
  "turn.waiting",
  "subthread.created",
  "husk.state",
  "thread.notice",
  "subscription.ended",
]);
export type HdEventKind = z.infer<typeof HdEventKindSchema>;

/**
 * The kinds of Discord events (#1036 Q4). The server skips the messages of
 * bots, and of the HD bot itself, and direct messages.
 * - `discord.mention`: a message that mentions the HD bot.
 * - `discord.reply`: a reply to a message of the HD bot.
 * - `discord.message`: each other message. Only a subscription that asks
 *   for this kind gets it.
 */
export const DiscordEventKindSchema = z.enum([
  "discord.mention",
  "discord.reply",
  "discord.message",
]);
export type DiscordEventKind = z.infer<typeof DiscordEventKindSchema>;

/** The kinds that a Discord subscription gets when it does not name kinds (#1036 Q4). */
export const DISCORD_DEFAULT_KINDS = [
  "discord.mention",
  "discord.reply",
] as const satisfies readonly DiscordEventKind[];

/**
 * Each kind of event that the event log can hold: the HD kinds, the GitHub
 * kinds (`GithubEventKind`), and the Discord kinds.
 */
export const EventKindSchema = z.enum([
  ...HdEventKindSchema.options,
  ...GithubEventKindSchema.options,
  ...DiscordEventKindSchema.options,
]);
export type EventKind = z.infer<typeof EventKindSchema>;

/** The sequence number of one event in the log: a whole number from 1. */
export const EventSeqSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

/**
 * A cursor in the event log: the `seq` of the last event that the reader
 * has. `0` is before the first event.
 */
export const EventCursorSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
