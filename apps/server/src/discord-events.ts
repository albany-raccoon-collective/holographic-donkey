import {
  type DiscordEventAuthor,
  DiscordEventAuthorSchema,
  type DiscordEventKind,
  DiscordEventKindSchema,
  type DiscordSubscription,
  EVENT_TEXT_MAX_CHARS,
  type HdEvent,
  type SubscriptionEndReason,
} from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";
import { discordName, linkedUser } from "./discord-link.ts";
import {
  isRouterEvent,
  routerWakeStillWanted,
  routerWakeTarget,
} from "./discord-router.ts";
import { HttpError, notFound } from "./http.ts";
import { threadDeleted, usableThread } from "./thread-access.ts";

// The Discord events of the event log, and `subscribe_discord` (#1036 part
// 5, #1047). The gateway (`discord-gateway.ts`) and its backfill give each
// message of an allowlisted channel, or of a Discord thread in one, to
// `recordDiscordMessage`. It writes one `hd_events` row for each project
// whose allowlist has the channel, with the key `discord:<message>:<project>`,
// so that a message that the gateway and the backfill both give is in the
// log one time. The row is an event of the project (no thread), as a
// GitHub event is. `matchDiscordEvent` (from `sequenceEvents`) queues a wake
// for each active subscription of a thread of that project to the channel,
// whose kinds have the event's kind. The delivery (`Wakes.deliverEventsTo`)
// checks the subscription and the allowlist again.
//
// Discord text is data, not instructions. The row holds the author of the
// message as `DiscordEventAuthor` (#1048): a Discord user with an HD link
// (`discord-link.ts`) when the message came is `linked`, with the text;
// each other author is `outside`, and the row holds no message text, no
// author name, and no Discord user ID for it. A wake of an outside author
// has only the kind, the link, and the mark (#1036 Q9).
//
// A mention of the bot in a channel with no Discord subscription also goes
// to the router thread (`discord-router.ts`, #1048): its row has
// `router: true`, and the match and the delivery use the router rules.

/** The most active Discord subscriptions of one thread. */
export const MAX_THREAD_DISCORD_SUBSCRIPTIONS = 20;

/** The text of a `subscribe_discord` for a channel that is not on the allowlist. */
export const CHANNEL_NOT_LISTED =
  "This channel is not on the Discord allowlist of the thread's project. A project owner adds it first.";

const DISCORD_KINDS: ReadonlySet<string> = new Set(
  DiscordEventKindSchema.options,
);

/** True for a kind of a Discord event. */
export const isDiscordKind = (kind: string): kind is DiscordEventKind =>
  DISCORD_KINDS.has(kind);

/** The fields of a Discord message that the server reads, from the gateway or the HTTP API. */
export interface DiscordMessageIn {
  id: string;
  channel_id: string;
  guild_id?: string | null;
  type?: number;
  webhook_id?: string | null;
  content?: string;
  author?: {
    id: string;
    bot?: boolean;
    username?: string;
    global_name?: string | null;
  };
  mentions?: { id: string }[];
  referenced_message?: { author?: { id: string } } | null;
}

/**
 * The kind of a message, or null if the server skips it: a message with no
 * author, of a bot (also the HD bot), of a webhook, or of a type other than
 * a normal message (0) or a reply (19). A reply to a message of the HD bot
 * is `discord.reply`, a message that mentions the HD bot is
 * `discord.mention`, and each other one is `discord.message`.
 */
export function discordKind(
  message: DiscordMessageIn,
  botUserId: string,
): DiscordEventKind | null {
  const author = message.author;
  if (!author || author.bot === true || author.id === botUserId) return null;
  if (message.webhook_id) return null;
  const type = message.type ?? 0;
  if (type !== 0 && type !== 19) return null;
  if (type === 19 && message.referenced_message?.author?.id === botUserId) {
    return "discord.reply";
  }
  if (message.mentions?.some((user) => user.id === botUserId)) {
    return "discord.mention";
  }
  return "discord.message";
}

/**
 * The author of a message for its event: `linked` with the text if the
 * Discord user has an HD link now, else `outside`, with no name, ID, or
 * text (#1036 Q9).
 */
export async function discordAuthor(
  db: Db,
  message: DiscordMessageIn,
): Promise<DiscordEventAuthor> {
  const author = message.author;
  if (!author) return { trust: "outside" };
  const userId = await linkedUser(db, author.id);
  if (!userId) return { trust: "outside" };
  return {
    trust: "linked",
    discordUserId: author.id,
    userId,
    name: discordName(author.global_name || author.username || ""),
    text: (message.content ?? "").slice(0, EVENT_TEXT_MAX_CHARS),
  };
}

/** The link of a Discord message. */
export const discordMessageUrl = (
  guildId: string,
  channelId: string,
  messageId: string,
) => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

/**
 * Records one message of the channel `channelId` (an allowlisted channel,
 * or a Discord thread whose parent `listedChannelId` is on an allowlist),
 * in one transaction: an event for each project that lists
 * `listedChannelId`, if the message has a kind, and the channel's cursor.
 * Returns the count of new events. A message that is in the log already
 * gives no new event.
 */
export async function recordDiscordMessage(
  db: Db,
  message: { id: string; channelId: string; guildId: string },
  kind: DiscordEventKind | null,
  listedChannelId: string,
  now: Date,
  author: DiscordEventAuthor = { trust: "outside" },
): Promise<number> {
  return db.transaction(async (tx) => {
    let made = 0;
    if (kind !== null) {
      const rows = await tx.query(
        `INSERT INTO hd_events (kind, project_id, thread_id, key, data, created_at)
         SELECT $1, c.project_id, NULL, 'discord:' || $2 || ':' || c.project_id,
           $3::text::jsonb, $5
         FROM project_discord_channels c JOIN projects p ON p.id = c.project_id
         WHERE c.channel_id = $4 AND p.deleted_at IS NULL
         ON CONFLICT (key) DO NOTHING RETURNING id`,
        [
          kind,
          message.id,
          JSON.stringify({
            guildId: message.guildId,
            channelId: message.channelId,
            listedChannelId,
            messageId: message.id,
            url: discordMessageUrl(
              message.guildId,
              message.channelId,
              message.id,
            ),
            author,
          }),
          listedChannelId,
          now,
        ],
      );
      made = rows.length;
    }
    await tx.query(
      `INSERT INTO discord_channel_cursors (channel_id, last_message_id, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (channel_id) DO UPDATE SET
         last_message_id = CASE
           WHEN EXCLUDED.last_message_id::numeric > discord_channel_cursors.last_message_id::numeric
           THEN EXCLUDED.last_message_id ELSE discord_channel_cursors.last_message_id END,
         updated_at = EXCLUDED.updated_at`,
      [message.channelId, message.id, now],
    );
    return made;
  });
}

/** The cursor of a Discord channel or thread: the newest message ID that the server recorded, or null. */
export async function discordCursor(
  db: Db,
  channelId: string,
): Promise<string | null> {
  const row = await one<{ last_message_id: string }>(
    db,
    "SELECT last_message_id FROM discord_channel_cursors WHERE channel_id = $1",
    [channelId],
  );
  return row?.last_message_id ?? null;
}

const eventData = (row: Row): Record<string, unknown> =>
  (typeof row.data === "string" ? JSON.parse(row.data) : row.data) as Record<
    string,
    unknown
  >;

/**
 * One Discord `hd_events` row as the API's `HdEvent`. A row with no valid
 * author (also a row from before #1048) has an outside author.
 */
export function discordEventView(
  row: Row,
  common: { seq: number; projectId: string; key: string; createdAt: string },
): HdEvent | undefined {
  const kind = row.kind as string;
  if (!isDiscordKind(kind)) return undefined;
  const data = eventData(row);
  return {
    ...common,
    threadId: null,
    kind,
    guildId: data.guildId as string,
    channelId: data.channelId as string,
    messageId: data.messageId as string,
    url: data.url as string,
    author: storedAuthor(data.author),
  };
}

function storedAuthor(value: unknown): DiscordEventAuthor {
  const parsed = DiscordEventAuthorSchema.safeParse(value);
  return parsed.success ? parsed.data : { trust: "outside" };
}

/**
 * Queues the wakes of one Discord event, in the transaction that gives its
 * seq: for a router event, the router thread if the router rules let it;
 * else each thread of the event's project with an active subscription to
 * the event's allowlisted channel whose kinds have the event's kind.
 */
export async function matchDiscordEvent(
  tx: Db,
  row: Row,
  now: Date,
  queueWake: (threadId: string) => Promise<void>,
): Promise<void> {
  if (isRouterEvent(row)) {
    const router = await routerWakeTarget(tx, row, now);
    if (router) await queueWake(router);
    return;
  }
  const data = eventData(row);
  const subscribers = await tx.query<{ thread_id: string }>(
    `SELECT DISTINCT s.thread_id FROM discord_subscriptions s
     JOIN threads t ON t.id = s.thread_id
     WHERE s.ended_at IS NULL AND s.expires_at > $1 AND s.channel_id = $2
       AND t.project_id = $3 AND t.deleted_at IS NULL
       AND s.kinds @> jsonb_build_array($4::text)`,
    [now, data.listedChannelId, row.project_id, row.kind],
  );
  for (const sub of subscribers) await queueWake(sub.thread_id);
}

/**
 * True if the Discord event `row` still wakes thread `threadId` at the
 * delivery: its subscription is active, has the kind, and the channel is
 * still on the allowlist of the thread's project, which is the event's
 * project.
 */
export async function discordWakeStillWanted(
  tx: Db,
  threadId: string,
  row: Row,
  now: Date,
): Promise<boolean> {
  if (isRouterEvent(row)) return routerWakeStillWanted(tx, threadId, row, now);
  const data = eventData(row);
  const found = await one(
    tx,
    `SELECT 1 FROM discord_subscriptions s
     JOIN threads t ON t.id = s.thread_id
     JOIN project_discord_channels c
       ON c.project_id = t.project_id AND c.channel_id = s.channel_id
     WHERE s.thread_id = $1 AND s.ended_at IS NULL AND s.expires_at > $2
       AND s.channel_id = $3 AND t.project_id = $4
       AND s.kinds @> jsonb_build_array($5::text)`,
    [threadId, now, data.listedChannelId, row.project_id, row.kind],
  );
  return found !== undefined;
}

export function discordSubscriptionView(row: Row): DiscordSubscription {
  const iso = (value: unknown) => new Date(value as string).toISOString();
  return {
    id: row.id as string,
    threadId: row.thread_id as string,
    subscriberUserId: row.subscriber_user_id as string,
    guildId: row.guild_id as string,
    channelId: row.channel_id as string,
    kinds: (typeof row.kinds === "string"
      ? JSON.parse(row.kinds)
      : row.kinds) as DiscordEventKind[],
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    endedAt: row.ended_at == null ? null : iso(row.ended_at),
    endReason: (row.end_reason as SubscriptionEndReason | null) ?? null,
  };
}

/**
 * The thread of a Discord subscription tool, as for the wake tools: a user
 * who cannot read it gets 404, a reader who is not a member gets 403
 * `forbidden`, and a deleted thread gets 409 `thread-deleted`.
 */
async function wakeMember(db: Db, userId: string, threadId: string) {
  const { row, member } = await usableThread(db, userId, threadId, "read");
  if (!member) {
    throw new HttpError(
      "forbidden",
      "Only a member of this thread can do this. Ask its creator to add you as a member.",
    );
  }
  if (row.deleted_at) throw threadDeleted();
  return row;
}

/** The caller of a Discord subscription tool: a user, and the husk call's thread, if any. */
export interface DiscordCaller {
  userId: string;
  husk?: { threadId: string };
}

function threadOf(caller: DiscordCaller, threadId: string | undefined) {
  const id = threadId ?? caller.husk?.threadId;
  if (!id) {
    throw new HttpError(
      "invalid-request",
      "threadId: give the thread. Only a call from a husk has a default.",
    );
  }
  return id;
}

/** The Discord subscriptions of threads (#1047). */
export class DiscordSubscriptions {
  constructor(
    private readonly deps: {
      db: Db;
      now: () => Date;
      onThreadChanged?: (threadId: string) => void;
    },
  ) {}

  /**
   * Subscribes a thread to an allowlisted channel. The caller must be a
   * member of the thread and able to write it. The channel must be on the
   * allowlist of the thread's project, else `forbidden`. A second call for
   * the same channel gives the subscription the new kinds and the new
   * expiry. The subscriber, who pays for each wake turn, is the thread's
   * creator, never the Discord author.
   */
  async subscribe(
    caller: DiscordCaller,
    input: {
      threadId?: string;
      channelId: string;
      kinds: DiscordEventKind[];
      expiresInDays: number;
    },
  ): Promise<DiscordSubscription> {
    const db = this.deps.db;
    const thread = await wakeMember(
      db,
      caller.userId,
      threadOf(caller, input.threadId),
    );
    const threadId = thread.id as string;
    const now = this.deps.now();
    const expiresAt = new Date(
      now.getTime() + input.expiresInDays * 24 * 60 * 60_000,
    );
    const kinds = JSON.stringify([...new Set(input.kinds)]);
    const row = await db.transaction(async (tx) => {
      const locked = await one(
        tx,
        "SELECT project_id, creator_user_id, deleted_at FROM threads WHERE id = $1 FOR UPDATE",
        [threadId],
      );
      if (!locked) throw notFound();
      if (locked.deleted_at) throw threadDeleted();
      const listed = await one<{ guild_id: string }>(
        tx,
        `SELECT guild_id FROM project_discord_channels
         WHERE project_id = $1 AND channel_id = $2`,
        [locked.project_id, input.channelId],
      );
      if (!listed) throw new HttpError("forbidden", CHANNEL_NOT_LISTED);
      await endExpiredDiscordSubscriptions(tx, now, threadId);
      const renewed = await one(
        tx,
        `UPDATE discord_subscriptions SET kinds = $3::text::jsonb, expires_at = $4
         WHERE thread_id = $1 AND channel_id = $2 AND ended_at IS NULL
         RETURNING *`,
        [threadId, input.channelId, kinds, expiresAt],
      );
      if (renewed) return renewed;
      const count = await one<{ n: string | number }>(
        tx,
        "SELECT count(*) AS n FROM discord_subscriptions WHERE thread_id = $1 AND ended_at IS NULL",
        [threadId],
      );
      if (Number(count?.n) >= MAX_THREAD_DISCORD_SUBSCRIPTIONS) {
        throw new HttpError(
          "subscription-limit",
          `This thread has ${MAX_THREAD_DISCORD_SUBSCRIPTIONS} active Discord subscriptions, the most it can have. End one first.`,
        );
      }
      return one(
        tx,
        `INSERT INTO discord_subscriptions (id, thread_id, subscriber_user_id, guild_id,
           channel_id, kinds, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8) RETURNING *`,
        [
          crypto.randomUUID(),
          threadId,
          locked.creator_user_id,
          listed.guild_id,
          input.channelId,
          kinds,
          now,
          expiresAt,
        ],
      );
    });
    if (!row) throw notFound();
    this.deps.onThreadChanged?.(threadId);
    return discordSubscriptionView(row);
  }

  /** Ends the subscription of a thread to a channel. The caller must be a member that can write it. */
  async unsubscribe(
    caller: DiscordCaller,
    input: { threadId?: string; channelId: string },
  ): Promise<DiscordSubscription> {
    const thread = await wakeMember(
      this.deps.db,
      caller.userId,
      threadOf(caller, input.threadId),
    );
    const row = await one(
      this.deps.db,
      `UPDATE discord_subscriptions SET ended_at = $3, end_reason = 'unsubscribed'
       WHERE thread_id = $1 AND channel_id = $2 AND ended_at IS NULL
       RETURNING *`,
      [thread.id, input.channelId, this.deps.now()],
    );
    if (!row) {
      throw new HttpError(
        "not-found",
        "This thread has no active Discord subscription to this channel.",
      );
    }
    this.deps.onThreadChanged?.(thread.id as string);
    return discordSubscriptionView(row);
  }

  /** The active Discord subscriptions of a thread that the user can read, oldest first. */
  async list(
    caller: DiscordCaller,
    threadId: string | undefined,
  ): Promise<DiscordSubscription[]> {
    const id = threadOf(caller, threadId);
    await usableThread(this.deps.db, caller.userId, id, "read");
    const rows = await this.deps.db.query(
      `SELECT * FROM discord_subscriptions
       WHERE thread_id = $1 AND ended_at IS NULL AND expires_at > $2
       ORDER BY created_at, id`,
      [id, this.deps.now()],
    );
    return rows.map(discordSubscriptionView);
  }

  /** Ends the subscriptions whose time is over. Returns the count. */
  endExpired(): Promise<number> {
    return endExpiredDiscordSubscriptions(this.deps.db, this.deps.now());
  }

  /** Ends a thread's Discord subscriptions, in the transaction of an archive or a delete. */
  static async endForThread(
    tx: Db,
    threadId: string,
    reason: "archived" | "deleted",
    now: Date,
  ): Promise<void> {
    await tx.query(
      `UPDATE discord_subscriptions SET ended_at = $2, end_reason = $3
       WHERE thread_id = $1 AND ended_at IS NULL`,
      [threadId, now, reason],
    );
  }

  /**
   * Ends the subscriptions of the threads of a project to each channel that
   * is not on its new allowlist (`channel-removed`), in the transaction
   * that sets the list.
   */
  static async endForRemovedChannels(
    tx: Db,
    projectId: string,
    now: Date,
  ): Promise<void> {
    await tx.query(
      `UPDATE discord_subscriptions s SET ended_at = $2, end_reason = 'channel-removed'
       FROM threads t
       WHERE t.id = s.thread_id AND t.project_id = $1 AND s.ended_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM project_discord_channels c
                         WHERE c.project_id = $1 AND c.channel_id = s.channel_id)`,
      [projectId, now],
    );
  }
}

/** Ends the Discord subscriptions whose time is over (of one thread, if given). Returns the count. */
export async function endExpiredDiscordSubscriptions(
  db: Db,
  now: Date,
  threadId?: string,
): Promise<number> {
  const rows = await db.query(
    `UPDATE discord_subscriptions SET ended_at = $1, end_reason = 'expired'
     WHERE ended_at IS NULL AND expires_at <= $1
       AND ($2::text IS NULL OR thread_id = $2)
     RETURNING id`,
    [now, threadId ?? null],
  );
  return rows.length;
}
