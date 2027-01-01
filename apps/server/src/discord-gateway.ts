import { z } from "zod";
import { type Db, one } from "./db.ts";
import type { Discord } from "./discord.ts";
import { THREAD_TYPES } from "./discord.ts";
import {
  type DiscordMessageIn,
  discordAuthor,
  discordCursor,
  discordKind,
  recordDiscordMessage,
} from "./discord-events.ts";
import type { DiscordLinks } from "./discord-link.ts";
import { recordRouterMention } from "./discord-router.ts";
import type { Logger } from "./log.ts";

// The Discord gateway source (#1036 part 5, #1047). The control plane opens
// one outbound WebSocket to the Discord gateway with the bot token (outbound
// only, so the LAN rule holds), with the intents GUILDS, GUILD_MESSAGES, and
// MESSAGE_CONTENT. Each MESSAGE_CREATE in an allowlisted channel, or in a
// Discord thread whose parent is allowlisted, goes to the event log
// (`recordDiscordMessage`).
//
// Loss: after a short break, the gateway RESUME replays the missed events.
// After a failed resume, or a restart of the server, the READY of a new
// session starts the backfill: for each allowlisted channel and each active
// Discord thread in one, the server reads the messages after the channel's
// cursor (the newest message ID that it recorded) with the HTTP API. A
// channel with no cursor is read from the last time that the gateway was
// connected. The message ID is in the event key, so a message that the
// gateway and the backfill both give is in the log one time.
//
// Router and link (#1048): a mention of the bot in any channel that the
// bot can see also goes to `recordRouterMention`, which writes a router
// event only when the router is on and the channel has no Discord
// subscription. On READY, the server sets the bot's one slash command,
// `/hd link`. Its INTERACTION_CREATE gets a one-time link code
// (`DiscordLinks.makeCode`) in an answer that only that Discord user sees
// (an ephemeral message). No log line holds the code or the interaction
// token.
//
// The bot token is a hard-line secret. It goes only into the IDENTIFY and
// RESUME payloads of the gateway and the `Authorization` header of the HTTP
// calls (`Discord.api`). No log line, event, or error text holds it: a log
// line has only a close code, an op code, or an error name, never a payload
// or a close reason.

/** The Discord gateway. Discord gives the URL to resume a session in READY. */
export const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg";

/** The query of each gateway URL: API v10, JSON frames, no compression. */
export const GATEWAY_QUERY = "?v=10&encoding=json";

/** GUILDS (1 << 0), GUILD_MESSAGES (1 << 9), and MESSAGE_CONTENT (1 << 15). */
export const GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

/**
 * The close codes after which the server does not connect again, until an
 * admin sets the bot token again: a bad token (4004), a bad shard (4010,
 * 4011), a bad API version (4012), and bad or not allowed intents (4013,
 * 4014). For 4014, an admin turns on the Message Content intent.
 */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);

/** The close codes after which a resume cannot work: a bad seq (4007), and a session that timed out (4009). */
const NEW_SESSION_CLOSE_CODES: ReadonlySet<number> = new Set([4007, 4009]);

/** The close code that the server uses to close a socket that it resumes later. */
const RESUME_CLOSE_CODE = 4000;

/** The first wait before a new connection, in ms. It doubles up to `MAX_RECONNECT_MS`. */
export const FIRST_RECONNECT_MS = 1_000;
export const MAX_RECONNECT_MS = 60_000;

/** The messages of one backfill read, the most that Discord gives. */
export const BACKFILL_PAGE = 100;
/** The most reads of one channel in one backfill. */
export const BACKFILL_MAX_PAGES = 10;

/** How often the server writes the time that the gateway was last connected. */
const SEEN_WRITE_MS = 30_000;

/** The first ms of Discord's snowflake time. */
const DISCORD_EPOCH = 1_420_070_400_000n;

/** The lowest snowflake of a time: a message after it is newer than the time. */
export function snowflakeAt(at: Date): string {
  const ms = BigInt(Math.max(0, at.getTime())) - DISCORD_EPOCH;
  return ((ms > 0n ? ms : 0n) << 22n).toString();
}

/** A gateway WebSocket. Tests give a fake. */
export interface GatewaySocket {
  send(data: string): void;
  close(code: number): void;
}

export interface GatewayHandlers {
  message(data: string): void;
  close(code: number): void;
}

export type GatewayConnect = (
  url: string,
  handlers: GatewayHandlers,
) => GatewaySocket;

/** The timers of the gateway. Tests give fakes, so that no test sleeps. */
export interface GatewayTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: GatewayTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** A real WebSocket. A text frame goes to `message`; a binary frame is not used (no compression). */
export const realConnect: GatewayConnect = (url, handlers) => {
  const ws = new WebSocket(url);
  ws.onmessage = (event) => {
    if (typeof event.data === "string") handlers.message(event.data);
  };
  ws.onclose = (event) => handlers.close(event.code);
  return {
    send: (data) => ws.send(data),
    close: (code) => ws.close(code),
  };
};

/** The slash command of the bot: `/hd link` (#1048). */
export const HD_COMMAND = {
  name: "hd",
  description: "Holographic Donkey",
  type: 1,
  options: [
    {
      type: 1,
      name: "link",
      description:
        "Get a one-time code that links your Discord account to your HD account.",
    },
  ],
};

/** The answer to `/hd link`. It holds the code, so only that Discord user sees it. */
export function linkCodeAnswer(code: string, webOrigin: string | undefined) {
  const where = webOrigin
    ? `${webOrigin.replace(/\/$/, "")}/settings/integrations/discord`
    : "HD, at Settings › Integrations › Discord";
  return `Your HD link code is ${code}. Enter it in ${where} while you are logged in to HD. The code works one time, for 10 minutes. Do not give it to another person.`;
}

/** Discord's EPHEMERAL message flag: only the user of the interaction sees the answer. */
export const EPHEMERAL = 1 << 6;

export interface DiscordGatewayDeps {
  db: Db;
  discord: Discord;
  /** The link codes of `/hd link` (#1048). Without it, the command is not set. */
  links?: DiscordLinks;
  /** The web UI origin, for the text of the `/hd link` answer. */
  webOrigin?: string;
  log: Logger;
  now: () => Date;
  /** Called after new events went to the log, so that the wakes run soon. */
  onRecorded: () => void;
  connect?: GatewayConnect;
  timers?: GatewayTimers;
  /** The gateway URL. Default `DISCORD_GATEWAY_URL`. */
  url?: string;
  /** A number in [0, 1), for the jitter of the heartbeat and the waits. */
  random?: () => number;
}

const Snowflake = z.string().regex(/^[0-9]{1,20}$/);

const FrameSchema = z.object({
  op: z.number().int(),
  d: z.unknown().optional(),
  s: z.number().int().nullish(),
  t: z.string().nullish(),
});

const MessageSchema = z.object({
  id: Snowflake,
  channel_id: Snowflake,
  guild_id: Snowflake.nullish(),
  type: z.number().int().optional(),
  webhook_id: Snowflake.nullish(),
  content: z.string().optional(),
  author: z
    .object({
      id: Snowflake,
      bot: z.boolean().optional(),
      username: z.string().optional(),
      global_name: z.string().nullish(),
    })
    .optional(),
  mentions: z.array(z.object({ id: Snowflake })).optional(),
  referenced_message: z
    .object({
      author: z.object({ id: Snowflake }).optional(),
    })
    .nullish(),
});

const ChannelSchema = z.object({
  id: Snowflake,
  type: z.number().int().optional(),
  parent_id: Snowflake.nullish(),
});

const ReadySchema = z.object({
  session_id: z.string().min(1).max(200),
  resume_gateway_url: z.string().regex(/^wss:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/),
  user: z.object({ id: Snowflake }),
  application: z.object({ id: Snowflake }).optional(),
});

const InteractionUserSchema = z.object({
  id: Snowflake,
  username: z.string().optional(),
  global_name: z.string().nullish(),
  bot: z.boolean().optional(),
});

/** An application command interaction (type 2). Its token is a secret: it goes only into the callback path. */
const InteractionSchema = z.object({
  id: Snowflake,
  type: z.literal(2),
  token: z.string().regex(/^[A-Za-z0-9._-]{1,500}$/),
  data: z.object({
    name: z.string(),
    options: z.array(z.object({ name: z.string() })).optional(),
  }),
  member: z.object({ user: InteractionUserSchema }).nullish(),
  user: InteractionUserSchema.nullish(),
});

/** The state of the gateway, for tests and logs. */
export type GatewayState =
  | "off"
  | "connecting"
  | "connected"
  | "waiting"
  | "stopped";

interface Session {
  id: string;
  resumeUrl: string;
}

/** The one gateway connection of the server (#1047). */
export class DiscordGateway {
  private readonly connect: GatewayConnect;
  private readonly timers: GatewayTimers;
  private readonly random: () => number;
  private socket?: GatewaySocket;
  /** Each connection has a new generation, so that a handler of an old one does nothing. */
  private generation = 0;
  private wanted = false;
  private token?: string;
  private botUserId?: string;
  private session?: Session;
  private seq: number | null = null;
  private heartbeat?: unknown;
  private retry?: unknown;
  private acked = true;
  private attempts = 0;
  private seenAt?: Date;
  private seenWritten = 0;
  /** The parent of each Discord thread, and null for a channel that is no thread. */
  private readonly parents = new Map<string, string | null>();
  /** The records and backfills run one at a time, in order. */
  private chain: Promise<void> = Promise.resolve();
  state: GatewayState = "off";

  constructor(private readonly deps: DiscordGatewayDeps) {
    this.connect = deps.connect ?? realConnect;
    this.timers = deps.timers ?? realTimers;
    this.random = deps.random ?? Math.random;
  }

  /** Connects, if an admin set the bot token. */
  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    void this.open().catch((error) => this.failed("open", error));
  }

  /** Closes the connection and connects no more. */
  stop(): void {
    this.wanted = false;
    this.end(1000);
    this.session = undefined;
    this.seq = null;
    this.token = undefined;
    this.state = "off";
  }

  /** An admin set or removed the bot token: a new session with the new token. */
  restart(): void {
    if (!this.wanted) return;
    this.stop();
    this.start();
  }

  /** Waits until the records and backfills that are queued now are done. For tests. */
  async idle(): Promise<void> {
    let last: Promise<void> | undefined;
    while (last !== this.chain) {
      last = this.chain;
      await last;
    }
  }

  private failed(step: string, error: unknown): void {
    // Only the error's name: no message can carry a value.
    this.deps.log.warn("discord gateway failed", {
      step,
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }

  private async open(): Promise<void> {
    if (!this.wanted || this.socket) return;
    const auth = await this.deps.discord.gatewayAuth();
    if (!this.wanted || this.socket) return;
    if (!auth) {
      this.state = "off";
      return;
    }
    if (this.seenAt === undefined) {
      const row = await one<{ seen_at: string }>(
        this.deps.db,
        "SELECT seen_at FROM discord_gateway_state WHERE id",
      );
      if (row && this.seenAt === undefined) {
        this.seenAt = new Date(row.seen_at);
      }
    }
    this.token = auth.token;
    this.botUserId = auth.botUserId;
    const generation = ++this.generation;
    const base = (
      this.session?.resumeUrl ??
      this.deps.url ??
      DISCORD_GATEWAY_URL
    ).replace(/\/?$/, "/");
    this.state = "connecting";
    this.acked = true;
    this.socket = this.connect(`${base}${GATEWAY_QUERY}`, {
      message: (data) => {
        if (generation !== this.generation) return;
        try {
          this.frame(data);
        } catch (error) {
          this.failed("frame", error);
        }
      },
      close: (code) => {
        if (generation !== this.generation) return;
        this.closed(code);
      },
    });
  }

  private send(op: number, d: unknown): void {
    this.socket?.send(JSON.stringify({ op, d }));
  }

  /** Ends the connection that is open now. Its handlers do nothing after this. */
  private end(code: number): void {
    this.generation++;
    if (this.heartbeat !== undefined) this.timers.clear(this.heartbeat);
    if (this.retry !== undefined) this.timers.clear(this.retry);
    this.heartbeat = undefined;
    this.retry = undefined;
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close(code);
    } catch (error) {
      this.failed("close", error);
    }
  }

  /** The socket closed, or the server closed it to resume. */
  private closed(code: number): void {
    this.end(RESUME_CLOSE_CODE);
    if (!this.wanted) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.deps.log.warn("discord gateway refused the connection", {
        closeCode: code,
      });
      this.session = undefined;
      this.state = "stopped";
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) this.session = undefined;
    this.deps.log.info("discord gateway closed", { closeCode: code });
    const wait = Math.min(
      MAX_RECONNECT_MS,
      FIRST_RECONNECT_MS * 2 ** Math.min(this.attempts, 10),
    );
    this.attempts++;
    this.state = "waiting";
    this.retry = this.timers.set(
      () => {
        this.retry = undefined;
        void this.open().catch((error) => this.failed("open", error));
      },
      Math.round(wait * (0.5 + this.random() / 2)),
    );
  }

  private frame(data: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const frame = FrameSchema.safeParse(raw);
    if (!frame.success) return;
    const { op, d, s, t } = frame.data;
    switch (op) {
      case 10: {
        const interval = (d as { heartbeat_interval?: unknown } | undefined)
          ?.heartbeat_interval;
        if (typeof interval !== "number" || interval < 1000) {
          this.closed(RESUME_CLOSE_CODE);
          return;
        }
        this.startHeartbeat(interval);
        if (this.session && this.seq !== null) {
          this.send(6, {
            token: this.token,
            session_id: this.session.id,
            seq: this.seq,
          });
        } else {
          this.identify();
        }
        return;
      }
      case 11:
        this.acked = true;
        void this.touchSeen();
        return;
      case 1:
        this.send(1, this.seq);
        return;
      case 7:
        this.closed(RESUME_CLOSE_CODE);
        return;
      case 9:
        if (d === true) {
          this.closed(RESUME_CLOSE_CODE);
          return;
        }
        // Not resumable: a new session, after the wait that Discord asks.
        this.session = undefined;
        this.seq = null;
        // No events come until the new READY: the gap starts now.
        this.state = "connecting";
        {
          const generation = this.generation;
          this.retry = this.timers.set(
            () => {
              this.retry = undefined;
              if (generation === this.generation) this.identify();
            },
            1000 + Math.round(this.random() * 4000),
          );
        }
        return;
      case 0: {
        if (typeof s === "number") this.seq = s;
        // The time before this frame: for READY, the end of the gap.
        const before = this.seenAt;
        void this.touchSeen();
        this.dispatch(t ?? "", d, before);
        return;
      }
      default:
        return;
    }
  }

  private identify(): void {
    this.send(2, {
      token: this.token,
      intents: GATEWAY_INTENTS,
      properties: { os: "linux", browser: "hd-server", device: "hd-server" },
    });
  }

  private startHeartbeat(interval: number): void {
    if (this.heartbeat !== undefined) this.timers.clear(this.heartbeat);
    const generation = this.generation;
    const beat = () => {
      if (generation !== this.generation) return;
      if (!this.acked) {
        // No ACK for the last heartbeat: the connection is dead. Resume.
        this.deps.log.info("discord gateway heartbeat not acknowledged");
        this.closed(RESUME_CLOSE_CODE);
        return;
      }
      this.acked = false;
      this.send(1, this.seq);
      this.heartbeat = this.timers.set(beat, interval);
    };
    this.heartbeat = this.timers.set(
      beat,
      Math.round(interval * this.random()),
    );
  }

  private dispatch(type: string, d: unknown, seenBefore?: Date): void {
    switch (type) {
      case "READY": {
        const ready = ReadySchema.safeParse(d);
        if (!ready.success) {
          this.deps.log.warn("discord gateway gave no valid READY");
          this.closed(RESUME_CLOSE_CODE);
          return;
        }
        this.session = {
          id: ready.data.session_id,
          resumeUrl: ready.data.resume_gateway_url,
        };
        this.botUserId = ready.data.user.id;
        this.attempts = 0;
        this.state = "connected";
        this.deps.log.info("discord gateway ready");
        // A new session: the events of the gap are not replayed.
        void this.touchSeen(true);
        const app = ready.data.application?.id;
        if (app && this.deps.links) {
          this.queue("commands", () => this.setCommands(app));
        }
        this.queue("backfill", () => this.backfill(seenBefore));
        return;
      }
      case "INTERACTION_CREATE": {
        const interaction = InteractionSchema.safeParse(d);
        if (!interaction.success) return;
        // Not in the chain: the answer must come within 3 s.
        void this.interaction(interaction.data).catch((error) =>
          this.failed("interaction", error),
        );
        return;
      }
      case "RESUMED":
        this.attempts = 0;
        this.state = "connected";
        this.deps.log.info("discord gateway resumed");
        void this.touchSeen(true);
        return;
      case "GUILD_CREATE": {
        const guild = d as { channels?: unknown; threads?: unknown };
        this.learn(guild.channels);
        this.learn(guild.threads);
        return;
      }
      case "THREAD_LIST_SYNC":
        this.learn((d as { threads?: unknown }).threads);
        return;
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        this.learn([d]);
        return;
      case "MESSAGE_CREATE": {
        const message = MessageSchema.safeParse(d);
        if (!message.success) return;
        // A message with no guild is a direct message: not now (#1036 Q4).
        const guildId = message.data.guild_id;
        if (!guildId) return;
        this.queue("message", () => this.record(message.data, guildId));
        return;
      }
      default:
        return;
    }
  }

  /** Keeps the parent of each Discord thread in a list of channels. */
  private learn(list: unknown): void {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const channel = ChannelSchema.safeParse(item);
      if (!channel.success) continue;
      const thread = THREAD_TYPES.has(channel.data.type ?? -1);
      this.parents.set(
        channel.data.id,
        thread ? (channel.data.parent_id ?? null) : null,
      );
    }
  }

  private queue(step: string, run: () => Promise<void>): void {
    this.chain = this.chain
      .then(run)
      .catch((error) => this.failed(step, error));
  }

  /**
   * Writes the time that the gateway was last connected, at most each
   * `SEEN_WRITE_MS`. Only a session that is READY or RESUMED moves it: from
   * the end of a session until the READY of a new one, a frame (such as an
   * ACK in the wait after op 9) does not move the start of the gap that the
   * backfill reads (#1126 review).
   */
  private async touchSeen(force = false): Promise<void> {
    if (this.state !== "connected") return;
    const now = this.deps.now();
    this.seenAt = now;
    if (!force && now.getTime() - this.seenWritten < SEEN_WRITE_MS) return;
    this.seenWritten = now.getTime();
    try {
      await this.deps.db.query(
        `INSERT INTO discord_gateway_state (id, seen_at) VALUES (true, $1)
         ON CONFLICT (id) DO UPDATE SET seen_at = greatest(discord_gateway_state.seen_at, EXCLUDED.seen_at)`,
        [now],
      );
    } catch (error) {
      this.failed("seen", error);
    }
  }

  /**
   * The allowlisted channel of a message's channel: the channel itself if a
   * project lists it, or the parent of a Discord thread if a project lists
   * the parent. Else null: the message is not for the event log.
   */
  private async listedChannel(channelId: string): Promise<string | null> {
    if (await this.listed(channelId)) return channelId;
    let parent = this.parents.get(channelId);
    if (parent === undefined && this.token) {
      const read = await this.deps.discord.api(
        this.token,
        `/channels/${channelId}`,
      );
      const channel =
        read.kind === "ok" ? ChannelSchema.safeParse(read.body) : undefined;
      if (channel?.success && channel.data.id === channelId) {
        parent = THREAD_TYPES.has(channel.data.type ?? -1)
          ? (channel.data.parent_id ?? null)
          : null;
        this.parents.set(channelId, parent);
      } else if (
        read.kind === "failed" &&
        (read.status === 403 || read.status === 404)
      ) {
        this.parents.set(channelId, null);
      }
    }
    if (parent && (await this.listed(parent))) return parent;
    return null;
  }

  private async listed(channelId: string): Promise<boolean> {
    const row = await one(
      this.deps.db,
      "SELECT 1 FROM project_discord_channels WHERE channel_id = $1 LIMIT 1",
      [channelId],
    );
    return row !== undefined;
  }

  /**
   * Records one message: for each project whose allowlist has its channel
   * (or the parent of its Discord thread), and, for a mention of the bot in
   * any channel, for the router (#1048).
   */
  private async record(
    message: DiscordMessageIn,
    guildId: string,
  ): Promise<void> {
    if (!this.botUserId) return;
    const kind = discordKind(message, this.botUserId);
    const listed = await this.listedChannel(message.channel_id);
    if (!listed && kind !== "discord.mention") return;
    const author =
      kind === null
        ? ({ trust: "outside" } as const)
        : await discordAuthor(this.deps.db, message);
    const ids = { id: message.id, channelId: message.channel_id, guildId };
    const now = this.deps.now();
    let made = 0;
    if (listed) {
      made += await recordDiscordMessage(
        this.deps.db,
        ids,
        kind,
        listed,
        now,
        author,
      );
    }
    if (kind === "discord.mention") {
      made += await recordRouterMention(this.deps.db, ids, author, listed, now);
    }
    if (made > 0) this.deps.onRecorded();
  }

  /** Sets the one slash command of the bot, `/hd link`, for all servers. */
  private async setCommands(applicationId: string): Promise<void> {
    const token = this.token;
    if (!token) return;
    const answer = await this.deps.discord.botApi(
      token,
      "PUT",
      `/applications/${applicationId}/commands`,
      [HD_COMMAND],
    );
    if (answer.kind !== "ok") {
      this.deps.log.warn("discord could not set the slash command", {
        status: answer.status,
      });
    }
  }

  /**
   * Answers `/hd link` with a new one-time code, in an ephemeral message.
   * Another command gets a short ephemeral answer with no code.
   */
  private async interaction(
    interaction: z.infer<typeof InteractionSchema>,
  ): Promise<void> {
    const token = this.token;
    const links = this.deps.links;
    if (!token || !links) return;
    const user = interaction.member?.user ?? interaction.user;
    const link =
      interaction.data.name === HD_COMMAND.name &&
      interaction.data.options?.[0]?.name === "link";
    let content = "This command is not known. Use /hd link.";
    if (link && user && user.bot !== true) {
      const code = await links.makeCode(
        user.id,
        user.global_name || user.username || "",
      );
      content = linkCodeAnswer(code, this.deps.webOrigin);
    }
    const answer = await this.deps.discord.botApi(
      token,
      "POST",
      `/interactions/${interaction.id}/${interaction.token}/callback`,
      {
        type: 4,
        data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } },
      },
    );
    if (answer.kind !== "ok") {
      this.deps.log.warn("discord could not answer a command", {
        status: answer.status,
      });
    }
  }

  /**
   * Reads the messages that the gateway did not give in the gap before a
   * new session: for each allowlisted channel, and each active Discord
   * thread in one, the messages after its cursor, or after `from` (the
   * last time that the gateway was connected) for one with no cursor. With
   * neither, the channel has no gap to fill.
   */
  private async backfill(from: Date | undefined): Promise<void> {
    const token = this.token;
    if (!token) return;
    const rows = await this.deps.db.query<{
      channel_id: string;
      guild_id: string;
    }>(
      "SELECT DISTINCT channel_id, guild_id FROM project_discord_channels ORDER BY channel_id",
    );
    const listed = new Set(rows.map((row) => row.channel_id));
    const targets = rows.map((row) => ({
      id: row.channel_id,
      guildId: row.guild_id,
    }));
    for (const guildId of new Set(rows.map((row) => row.guild_id))) {
      const read = await this.deps.discord.api(
        token,
        `/guilds/${guildId}/threads/active`,
      );
      if (read.kind !== "ok") {
        this.deps.log.warn("discord backfill could not list threads", {
          status: read.status,
        });
        continue;
      }
      const threads = z
        .object({ threads: z.array(z.unknown()) })
        .safeParse(read.body);
      if (!threads.success) continue;
      this.learn(threads.data.threads);
      for (const item of threads.data.threads) {
        const thread = ChannelSchema.safeParse(item);
        if (
          thread.success &&
          thread.data.parent_id &&
          listed.has(thread.data.parent_id)
        ) {
          targets.push({ id: thread.data.id, guildId });
        }
      }
    }
    for (const target of targets) {
      if (!this.wanted || this.token !== token) return;
      let after =
        (await discordCursor(this.deps.db, target.id)) ??
        (from ? snowflakeAt(from) : null);
      if (after === null) continue;
      for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
        const read = await this.deps.discord.api(
          token,
          `/channels/${target.id}/messages?after=${after}&limit=${BACKFILL_PAGE}`,
        );
        if (read.kind !== "ok") {
          this.deps.log.warn("discord backfill could not read a channel", {
            status: read.status,
          });
          break;
        }
        const list = z.array(z.unknown()).safeParse(read.body);
        if (!list.success) break;
        const messages = list.data
          .map((item) => MessageSchema.safeParse(item))
          .filter((parsed) => parsed.success)
          .map((parsed) => parsed.data)
          .filter((message) => BigInt(message.id) > BigInt(after as string))
          .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        for (const message of messages) {
          await this.record(
            { ...message, channel_id: target.id },
            target.guildId,
          );
        }
        const last = messages.at(-1);
        if (!last || list.data.length < BACKFILL_PAGE) break;
        after = last.id;
      }
    }
  }
}
