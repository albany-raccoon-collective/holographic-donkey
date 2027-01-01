import {
  DISCORD_LINK_CODE_TTL_SECONDS,
  type DiscordLinkView,
} from "@holographic-donkey/protocol";
import type { AuditLog } from "./audit.ts";
import { type Db, one } from "./db.ts";
import { HttpError } from "./http.ts";
import type { Logger } from "./log.ts";

// The Discord account link (#1036 part 6 Q5, #1048). A Discord user runs
// `/hd link`. The gateway (`discord-gateway.ts`) gets the command as an
// interaction, and `makeCode` gives a one-time code, which the bot sends in
// an answer that only that Discord user sees. The user enters the code in
// the web UI while logged in to HD, and `redeem` links the Discord user of
// the code to the logged-in HD user. This proves both accounts and needs no
// OAuth secret.
//
// This is an auth step. The code is a secret of one person:
// - The server keeps only the SHA-256 of the code, never the code.
// - No log line, audit row, event, or error text holds the code.
// - A code is good for `DISCORD_LINK_CODE_TTL_SECONDS` after `/hd link`, and
//   works one time: the link marks it used in the transaction of the link.
// - A new code of the same Discord user replaces the old one.
// - An HD user has at most `MAX_FAILED_REDEEMS` wrong codes in
//   `FAILED_REDEEM_WINDOW_MS`, so a code cannot be guessed.

/** The Crockford base 32 alphabet (no I, L, O, or U), as `DiscordLinkCodeSchema`. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The length of a code. */
const CODE_LENGTH = 8;

/** The most wrong codes of one HD user in `FAILED_REDEEM_WINDOW_MS`. */
export const MAX_FAILED_REDEEMS = 10;
export const FAILED_REDEEM_WINDOW_MS = 10 * 60_000;

/** The text of a code that is wrong, used, or too old. It never holds the code. */
export const BAD_LINK_CODE =
  "This code is not valid. It is wrong, was used, or is older than 10 minutes. Run /hd link in Discord again to get a new code.";

/** A new random code. 256 is a multiple of 32, so each character has the same chance. */
export function newLinkCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (byte) => ALPHABET[byte % 32]).join("");
}

/** The SHA-256 of a code, in hex: the only form of a code in the database. */
export function linkCodeHash(code: string): string {
  return new Bun.CryptoHasher("sha256").update(code).digest("hex");
}

/** The Discord name of an author, cut to the 100 characters of `DiscordLinkViewSchema`. */
export const discordName = (name: string) => name.slice(0, 100);

function linkView(row: {
  discord_user_id: string;
  discord_name: string;
  linked_at: unknown;
}): DiscordLinkView {
  return {
    discordUserId: row.discord_user_id,
    discordName: row.discord_name,
    linkedAt: new Date(row.linked_at as string).toISOString(),
  };
}

/** The HD user of a Discord user, if the Discord user linked one. */
export async function linkedUser(
  db: Db,
  discordUserId: string,
): Promise<string | undefined> {
  const row = await one<{ user_id: string }>(
    db,
    "SELECT user_id FROM discord_links WHERE discord_user_id = $1",
    [discordUserId],
  );
  return row?.user_id;
}

export class DiscordLinks {
  /** The times of the wrong codes of each HD user, in memory. */
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly deps: {
      db: Db;
      audit: AuditLog;
      log: Logger;
      now: () => Date;
    },
  ) {}

  /**
   * A new code for the Discord user of `/hd link`. It replaces each code of
   * that Discord user that was not used. Returns the code, which only the
   * answer to that Discord user gets.
   */
  async makeCode(discordUserId: string, name: string): Promise<string> {
    const now = this.deps.now();
    const code = newLinkCode();
    await this.deps.db.transaction(async (tx) => {
      // Old codes of the user, and codes that are over for 1 day, go.
      await tx.query(
        `DELETE FROM discord_link_codes
         WHERE discord_user_id = $1 OR expires_at < $2`,
        [discordUserId, new Date(now.getTime() - 24 * 60 * 60_000)],
      );
      await tx.query(
        `INSERT INTO discord_link_codes (code_hash, discord_user_id, discord_name, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          linkCodeHash(code),
          discordUserId,
          discordName(name),
          now,
          new Date(now.getTime() + DISCORD_LINK_CODE_TTL_SECONDS * 1000),
        ],
      );
    });
    this.deps.log.info("discord link code made", { discordUserId });
    return code;
  }

  /** The Discord link of an HD user, or null. */
  async get(userId: string): Promise<DiscordLinkView | null> {
    const row = await one<{
      discord_user_id: string;
      discord_name: string;
      linked_at: unknown;
    }>(
      this.deps.db,
      "SELECT discord_user_id, discord_name, linked_at FROM discord_links WHERE user_id = $1",
      [userId],
    );
    return row ? linkView(row) : null;
  }

  private tooManyFailures(userId: string, now: number): boolean {
    const recent = (this.failures.get(userId) ?? []).filter(
      (at) => now - at < FAILED_REDEEM_WINDOW_MS,
    );
    this.failures.set(userId, recent);
    return recent.length >= MAX_FAILED_REDEEMS;
  }

  /**
   * Links the Discord user of `code` to the HD user `userId`. The code must
   * not be used and not be older than the TTL, else 400 with
   * `BAD_LINK_CODE`. The link replaces the old link of the HD user and of
   * the Discord user. The code is used in the same transaction, so two
   * redeems of one code give one link.
   */
  async redeem(
    userId: string,
    code: string,
    ip: string,
  ): Promise<DiscordLinkView> {
    const now = this.deps.now();
    if (this.tooManyFailures(userId, now.getTime())) {
      throw new HttpError(
        "rate-limited",
        "Too many wrong codes. Wait 10 minutes, then try again.",
      );
    }
    const linked = await this.deps.db.transaction(async (tx) => {
      const used = await one<{ discord_user_id: string; discord_name: string }>(
        tx,
        `UPDATE discord_link_codes SET used_at = $2
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2
         RETURNING discord_user_id, discord_name`,
        [linkCodeHash(code), now],
      );
      if (!used) return undefined;
      await tx.query(
        "DELETE FROM discord_links WHERE user_id = $1 OR discord_user_id = $2",
        [userId, used.discord_user_id],
      );
      return one<{
        discord_user_id: string;
        discord_name: string;
        linked_at: unknown;
      }>(
        tx,
        `INSERT INTO discord_links (discord_user_id, user_id, discord_name, linked_at)
         VALUES ($1, $2, $3, $4) RETURNING discord_user_id, discord_name, linked_at`,
        [used.discord_user_id, userId, used.discord_name, now],
      );
    });
    if (!linked) {
      this.failures.get(userId)?.push(now.getTime());
      this.deps.log.info("discord link code refused", { userId });
      throw new HttpError("invalid-request", BAD_LINK_CODE);
    }
    await this.deps.audit.record({
      action: "integration.discord-linked",
      actorUserId: userId,
      subjectUserId: userId,
      ip,
      details: {
        integration: "discord",
        discordUserId: linked.discord_user_id,
      },
    });
    this.deps.log.info("discord account linked", {
      userId,
      discordUserId: linked.discord_user_id,
    });
    return linkView(linked);
  }

  /** Removes the Discord link of an HD user. False if the user had none. */
  async unlink(userId: string, ip: string): Promise<boolean> {
    const removed = await this.deps.db.query<{ discord_user_id: string }>(
      "DELETE FROM discord_links WHERE user_id = $1 RETURNING discord_user_id",
      [userId],
    );
    const row = removed[0];
    if (!row) return false;
    await this.deps.audit.record({
      action: "integration.discord-unlinked",
      actorUserId: userId,
      subjectUserId: userId,
      ip,
      details: { integration: "discord", discordUserId: row.discord_user_id },
    });
    return true;
  }
}
