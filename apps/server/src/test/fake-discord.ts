// A fake Discord HTTP API for the Discord integration tests (#496). It
// never calls the real Discord. Every token holds `test-token-not-real`.

export const BOT_ID = "900000000000000001";
export const GUILD_ID = "800000000000000001";
/** A channel that the tests put on the allowlist. */
export const LISTED = "100000000000000001";
/** A channel that the tests never put on the allowlist. */
export const UNLISTED = "100000000000000002";
/** A thread in `LISTED`. */
export const THREAD_IN_LISTED = "200000000000000001";
/** A thread in `UNLISTED`: its `parent_id` is not on the allowlist. */
export const THREAD_IN_UNLISTED = "200000000000000002";
/** A category (type 4). */
export const CATEGORY = "100000000000000003";
/** A text channel in `CATEGORY`: its `parent_id` is the category, but it is no thread. */
export const IN_CATEGORY = "100000000000000004";
/** An announcement channel (type 5). */
export const ANNOUNCE = "100000000000000005";
/** A voice channel (type 2). */
export const VOICE = "100000000000000006";
/** A forum channel (type 15). */
export const FORUM = "100000000000000007";
/** A DM channel. */
export const DM = "300000000000000001";
/** A channel that the bot cannot see (403). */
export const HIDDEN = "400000000000000001";
/** A user who writes messages. */
export const USER_ID = "500000000000000001";

export const BOT_TOKEN = "discord-bot-test-token-not-real-0001";

export interface FakeDiscordRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

interface FakeChannel {
  id: string;
  type: number;
  name?: string;
  guild_id?: string;
  parent_id?: string;
}

export class FakeDiscord {
  readonly requests: FakeDiscordRequest[] = [];
  /** The tokens that Discord accepts. */
  readonly tokens = new Set([BOT_TOKEN]);
  /** The `bot` field of `/users/@me`. */
  isBot = true;
  readonly channels = new Map<string, FakeChannel>([
    [LISTED, { id: LISTED, type: 0, name: "general", guild_id: GUILD_ID }],
    [
      UNLISTED,
      { id: UNLISTED, type: 0, name: "secret-plans", guild_id: GUILD_ID },
    ],
    [
      THREAD_IN_LISTED,
      {
        id: THREAD_IN_LISTED,
        type: 11,
        name: "a thread",
        guild_id: GUILD_ID,
        parent_id: LISTED,
      },
    ],
    [
      THREAD_IN_UNLISTED,
      {
        id: THREAD_IN_UNLISTED,
        type: 11,
        name: "another thread",
        guild_id: GUILD_ID,
        parent_id: UNLISTED,
      },
    ],
    [
      CATEGORY,
      { id: CATEGORY, type: 4, name: "a category", guild_id: GUILD_ID },
    ],
    [
      IN_CATEGORY,
      {
        id: IN_CATEGORY,
        type: 0,
        name: "in-category",
        guild_id: GUILD_ID,
        parent_id: CATEGORY,
      },
    ],
    [ANNOUNCE, { id: ANNOUNCE, type: 5, name: "news", guild_id: GUILD_ID }],
    [VOICE, { id: VOICE, type: 2, name: "voice", guild_id: GUILD_ID }],
    [FORUM, { id: FORUM, type: 15, name: "forum", guild_id: GUILD_ID }],
    [DM, { id: DM, type: 1 }],
  ]);
  /** The messages of each channel, newest first. A test that adds one keeps the order. */
  readonly messages = new Map<string, Record<string, unknown>[]>();
  /** How many of the next requests get 429. */
  rateLimited = 0;
  /** The `retry_after` of a 429, in seconds. */
  retryAfter = 0.01;
  /** The next answers echo the request's Authorization header. */
  echoToken = false;
  private serial = 0;
  private server?: ReturnType<typeof Bun.serve>;

  start(): this {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handle(req),
    });
    return this;
  }

  stop(): void {
    this.server?.stop(true);
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.server?.port}/api/v10`;
  }

  /** The requests to a path, such as `/channels/<id>/messages`. */
  to(method: string, path: string): FakeDiscordRequest[] {
    return this.requests.filter(
      (r) => r.method === method && r.path.split("?")[0] === path,
    );
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = `${url.pathname.replace(/^\/api\/v10/, "")}${url.search}`;
    const text = await req.text();
    const authorization = req.headers.get("authorization");
    this.requests.push({
      method: req.method,
      path,
      authorization,
      body: text ? JSON.parse(text) : undefined,
    });
    if (this.rateLimited > 0) {
      this.rateLimited--;
      return Response.json(
        {
          message: "You are being rate limited.",
          retry_after: this.retryAfter,
          global: false,
        },
        { status: 429 },
      );
    }
    const token = authorization?.replace(/^Bot /, "") ?? "";
    if (!authorization?.startsWith("Bot ") || !this.tokens.has(token)) {
      return Response.json({ message: "401: Unauthorized" }, { status: 401 });
    }
    const echo = this.echoToken ? { echo: authorization } : {};
    const parts = url.pathname.replace(/^\/api\/v10/, "").split("/");
    if (req.method === "GET" && path === "/users/@me") {
      return Response.json({
        id: BOT_ID,
        username: "hd-test-bot",
        bot: this.isBot,
        ...echo,
      });
    }
    if (
      req.method === "GET" &&
      parts[1] === "guilds" &&
      parts[3] === "threads" &&
      parts[4] === "active"
    ) {
      // The active threads of a guild (#1047): each thread channel.
      return Response.json({
        threads: [...this.channels.values()].filter(
          (c) => c.guild_id === parts[2] && [10, 11, 12].includes(c.type),
        ),
        members: [],
        ...echo,
      });
    }
    // The slash command of the bot, and the answers to commands (#1048).
    if (
      req.method === "PUT" &&
      parts[1] === "applications" &&
      parts[3] === "commands"
    ) {
      return Response.json(JSON.parse(text));
    }
    if (
      req.method === "POST" &&
      parts[1] === "interactions" &&
      parts[4] === "callback"
    ) {
      return new Response(null, { status: 204 });
    }
    if (parts[1] !== "channels" || !parts[2]) {
      return Response.json({ message: "404: Not Found" }, { status: 404 });
    }
    const id = parts[2];
    if (id === HIDDEN) {
      return Response.json({ message: "Missing Access" }, { status: 403 });
    }
    const channel = this.channels.get(id);
    if (!channel) {
      return Response.json({ message: "Unknown Channel" }, { status: 404 });
    }
    if (req.method === "GET" && parts.length === 3) {
      return Response.json({ ...channel, ...echo });
    }
    if (parts[3] !== "messages" || parts.length !== 4) {
      return Response.json({ message: "404: Not Found" }, { status: 404 });
    }
    if (req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const after = url.searchParams.get("after");
      const all = this.messages.get(id) ?? [];
      // With after, Discord gives the oldest `limit` messages after it,
      // newest first (#1047).
      const list =
        after === null
          ? all.slice(0, limit)
          : all
              .filter((m) => BigInt(m.id as string) > BigInt(after))
              .slice(-limit);
      return Response.json(
        this.echoToken ? [...list, { id: "1".repeat(18), ...echo }] : list,
      );
    }
    if (req.method === "POST") {
      this.serial++;
      return Response.json({
        id: `6000000000000${String(this.serial).padStart(5, "0")}`,
        channel_id: id,
        content: (JSON.parse(text) as { content?: string }).content,
        author: { id: BOT_ID, username: "hd-test-bot", bot: true },
        ...echo,
      });
    }
    return Response.json({ message: "405" }, { status: 405 });
  }
}

/** A message of another user, as Discord gives it. */
export function userMessage(
  id: string,
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    type: 0,
    content,
    timestamp: "2026-12-30T10:00:00.000000+00:00",
    edited_timestamp: null,
    author: { id: USER_ID, username: "someone", global_name: "Some One" },
    attachments: [],
    embeds: [],
    ...extra,
  };
}
