import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sha256 } from "./crypto.ts";
import {
  type ActiveUser,
  activeUser,
  Client,
  createUser,
  type Harness,
  PASSWORD,
  reauth,
  startServer,
  WEB_ORIGIN,
} from "./test/harness.ts";

const DAY_MS = 24 * 3_600_000;

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

/** Makes a token through the API, with a fresh reauth. */
async function make(
  user: ActiveUser,
  input: Record<string, unknown> = { name: "laptop", scope: "read" },
) {
  await reauth(h, user);
  const reply = await user.client.req("POST", "/api/me/mcp-tokens", input);
  expect(reply.status).toBe(201);
  return reply.body as {
    value: string;
    token: { id: string; scope: string; expiresAt: string; createdAt: string };
  };
}

const resolve = (value: string | undefined) =>
  h.app.services.mcpTokens.resolve(value);

describe("making a token", () => {
  test("needs a recent authentication, and shows the value one time", async () => {
    const user = await activeUser(h, "alice");
    h.advance(11 * 60_000);
    const refused = await user.client.req("POST", "/api/me/mcp-tokens", {
      name: "laptop",
      scope: "read",
    });
    expect([refused.status, refused.body.error.code]).toEqual([
      403,
      "reauth-required",
    ]);
    expect(await h.db.query("SELECT 1 FROM mcp_tokens")).toHaveLength(0);

    const { value, token } = await make(user);
    expect(value).toMatch(/^hd_mcp_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(value.slice(7), "base64url")).toHaveLength(32);
    expect(Object.keys(token).sort()).toEqual(
      [
        "createdAt",
        "expired",
        "expiresAt",
        "id",
        "lastUsedAt",
        "name",
        "scope",
      ].sort(),
    );

    const list = await user.client.req("GET", "/api/me/mcp-tokens");
    expect(list.status).toBe(200);
    expect(list.body.tokens).toEqual([
      {
        id: token.id,
        name: "laptop",
        scope: "read",
        createdAt: token.createdAt,
        expiresAt: token.expiresAt,
        lastUsedAt: null,
        expired: false,
      },
    ]);
    const text = JSON.stringify(list.body);
    expect(text).not.toContain(value);
    expect(text).not.toContain(sha256(value));
  });

  test("Postgres keeps only the SHA-256 hash of the value", async () => {
    const user = await activeUser(h, "alice");
    const { value } = await make(user);
    const rows = await h.db.query<{ token_hash: string }>(
      "SELECT * FROM mcp_tokens",
    );
    expect(rows.map((row) => row.token_hash)).toEqual([sha256(value)]);
    const all = JSON.stringify(rows);
    expect(all).not.toContain(value);
    expect(all).not.toContain(value.slice(7));
  });

  test("needs an active session", async () => {
    await createUser(h, "alice");
    const client = new Client(h);
    await client.req("GET", "/api/auth/csrf");
    // A new user without a second factor stays in stage enroll.
    await client.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    const reply = await client.req("POST", "/api/me/mcp-tokens", {
      name: "laptop",
      scope: "read",
    });
    expect(reply.body.error.code).toBe("second-factor-required");
    expect((await new Client(h).req("GET", "/api/me/mcp-tokens")).status).toBe(
      401,
    );
  });

  test("refuses a name, scope, or expiry outside the allowed values", async () => {
    const user = await activeUser(h, "alice");
    await reauth(h, user);
    const bad: Record<string, unknown>[] = [
      { scope: "read" },
      { name: "", scope: "read" },
      { name: "   ", scope: "read" },
      { name: "x".repeat(65), scope: "read" },
      { name: 7, scope: "read" },
      { name: "laptop" },
      { name: "laptop", scope: "admin" },
      { name: "laptop", scope: "READ" },
      { name: "laptop", scope: "read", expiresInDays: 0 },
      { name: "laptop", scope: "read", expiresInDays: 1 },
      { name: "laptop", scope: "read", expiresInDays: 31 },
      { name: "laptop", scope: "read", expiresInDays: 365 },
      { name: "laptop", scope: "read", expiresInDays: "30" },
      { name: "laptop", scope: "read", expiresInDays: null },
    ];
    for (const input of bad) {
      const reply = await user.client.req("POST", "/api/me/mcp-tokens", input);
      expect([input, reply.status, reply.body.error.code]).toEqual([
        input,
        400,
        "invalid-request",
      ]);
    }
    expect(await h.db.query("SELECT 1 FROM mcp_tokens")).toHaveLength(0);
    const longest = await user.client.req("POST", "/api/me/mcp-tokens", {
      name: ` ${"x".repeat(64)} `,
      scope: "send",
    });
    expect(longest.status).toBe(201);
    expect(longest.body.token.name).toBe("x".repeat(64));
  });

  test("expires after 7, 30, or 90 days, with 30 as the default", async () => {
    const user = await activeUser(h, "alice");
    for (const [days, expected] of [
      [7, 7],
      [30, 30],
      [90, 90],
      [undefined, 30],
    ] as const) {
      const { token } = await make(user, {
        name: `t${days}`,
        scope: "read",
        expiresInDays: days,
      });
      expect([
        days,
        Date.parse(token.expiresAt) - Date.parse(token.createdAt),
      ]).toEqual([days, expected * DAY_MS]);
      expect(token.createdAt).toBe(new Date(h.clock.t).toISOString());
    }
  });

  test("the list shows the newest token first", async () => {
    const user = await activeUser(h, "alice");
    const older = await make(user, { name: "older", scope: "read" });
    h.advance(1000);
    const newer = await make(user, { name: "newer", scope: "read" });
    const list = await user.client.req("GET", "/api/me/mcp-tokens");
    expect(list.body.tokens.map((t: { id: string }) => t.id)).toEqual([
      newer.token.id,
      older.token.id,
    ]);
  });

  test("has no limit on the count of live tokens", async () => {
    const user = await activeUser(h, "alice");
    await reauth(h, user);
    for (let i = 0; i < 12; i++) {
      const reply = await user.client.req("POST", "/api/me/mcp-tokens", {
        name: `t${i}`,
        scope: "read",
      });
      expect(reply.status).toBe(201);
    }
    const list = await user.client.req("GET", "/api/me/mcp-tokens");
    expect(list.body.tokens).toHaveLength(12);
  });
});

describe("the lookup for /mcp", () => {
  test("finds the token, its user, and its scope", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const read = await make(alice, { name: "r", scope: "read" });
    const send = await make(bob, { name: "s", scope: "send" });
    const a = await resolve(read.value);
    const b = await resolve(send.value);
    expect([a?.user.id, a?.user.username, a?.token.id, a?.token.scope]).toEqual(
      [alice.id, "alice", read.token.id, "read"],
    );
    expect([b?.user.id, b?.user.username, b?.token.id, b?.token.scope]).toEqual(
      [bob.id, "bob", send.token.id, "send"],
    );
  });

  test("finds nothing for a changed, unknown, or empty value", async () => {
    const user = await activeUser(h, "alice");
    const { value } = await make(user);
    const last = value.at(-1) === "A" ? "B" : "A";
    const first = value[7] === "A" ? "B" : "A";
    for (const wrong of [
      value.slice(0, -1) + last,
      `${value.slice(0, 7)}${first}${value.slice(8)}`,
      value.slice(0, -1),
      `${value}A`,
      value.slice(7),
      sha256(value),
      "",
      undefined,
    ]) {
      expect([wrong, await resolve(wrong)]).toEqual([wrong, undefined]);
    }
    expect((await resolve(value))?.user.username).toBe("alice");
  });

  test("finds nothing once the token expires", async () => {
    const user = await activeUser(h, "alice");
    const { value, token } = await make(user, {
      name: "week",
      scope: "read",
      expiresInDays: 7,
    });
    const expires = Date.parse(token.expiresAt);
    // A request on day 6 keeps the session from its 7-day idle end.
    h.advance(6 * DAY_MS);
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.clock.t = expires - 1000;
    expect((await resolve(value))?.token.id).toBe(token.id);
    expect(
      (await user.client.req("GET", "/api/me/mcp-tokens")).body.tokens,
    ).toHaveLength(1);
    expect(
      (await user.client.req("GET", "/api/me/mcp-tokens")).body.tokens[0]
        .expired,
    ).toBe(false);
    h.clock.t = expires;
    expect(await resolve(value)).toBeUndefined();
    const list = (await user.client.req("GET", "/api/me/mcp-tokens")).body
      .tokens;
    expect(
      list.map((t: { id: string; expired: boolean }) => [t.id, t.expired]),
    ).toEqual([[token.id, true]]);
    // An expired token is not live, so it cannot be revoked either.
    await reauth(h, user);
    expect(
      (await user.client.req("DELETE", `/api/me/mcp-tokens/${token.id}`))
        .status,
    ).toBe(404);
  });

  test("the list shows a token that expired 6 days ago, not one that expired 8 days ago", async () => {
    const user = await activeUser(h, "alice");
    const week = { scope: "read", expiresInDays: 7 };
    const older = await make(user, { name: "older", ...week });
    h.advance(2 * DAY_MS);
    const newer = await make(user, { name: "newer", ...week });
    const live = await make(user, { name: "live", scope: "read" });
    // Requests at most 6 days apart keep the session from its idle end.
    h.clock.t = Date.parse(newer.token.expiresAt) - DAY_MS;
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.clock.t = Date.parse(newer.token.expiresAt) + 5 * DAY_MS;
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.clock.t = Date.parse(older.token.expiresAt) + 8 * DAY_MS;
    // make() reauths 30 seconds before it makes the token.
    const sinceNewer = h.clock.t - Date.parse(newer.token.expiresAt);
    expect(sinceNewer).toBe(6 * DAY_MS - 30_000);
    const list = await user.client.req("GET", "/api/me/mcp-tokens");
    expect(
      list.body.tokens.map((t: { name: string; expired: boolean }) => [
        t.name,
        t.expired,
      ]),
    ).toEqual([
      ["live", false],
      ["newer", true],
    ]);
    // An expired token in the list still does not work.
    expect(await resolve(newer.value)).toBeUndefined();
    expect(await resolve(older.value)).toBeUndefined();
    expect((await resolve(live.value))?.token.id).toBe(live.token.id);
  });

  test("the list drops an expired token exactly 7 days after its expiry", async () => {
    const user = await activeUser(h, "alice");
    const { token } = await make(user, {
      name: "week",
      scope: "read",
      expiresInDays: 7,
    });
    const expires = Date.parse(token.expiresAt);
    const listed = async () =>
      (await user.client.req("GET", "/api/me/mcp-tokens")).body.tokens.map(
        (t: { id: string; expired: boolean }) => [t.id, t.expired],
      );
    // Requests at most 6 days apart keep the session from its idle end.
    h.clock.t = expires - DAY_MS;
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.clock.t = expires + 5 * DAY_MS;
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.clock.t = expires + 7 * DAY_MS - 1;
    expect(await listed()).toEqual([[token.id, true]]);
    h.clock.t = expires + 7 * DAY_MS;
    expect(await listed()).toEqual([]);
  });

  test("writes last_used_at at most each 60 seconds", async () => {
    const user = await activeUser(h, "alice");
    const { value, token } = await make(user);
    const lastUsed = async () =>
      (await user.client.req("GET", "/api/me/mcp-tokens")).body.tokens[0]
        .lastUsedAt;
    expect(await lastUsed()).toBeNull();
    const firstUse = new Date(h.clock.t).toISOString();
    await resolve(value);
    expect(await lastUsed()).toBe(firstUse);
    h.advance(30_000);
    await resolve(value);
    h.advance(30_000);
    await resolve(value);
    expect(await lastUsed()).toBe(firstUse);
    h.advance(1000);
    await resolve(value);
    expect(await lastUsed()).toBe(new Date(h.clock.t).toISOString());
    expect((await resolve(value))?.token.id).toBe(token.id);
  });
});

describe("revoking a token", () => {
  test("needs a recent authentication, with the same error as a passkey delete", async () => {
    const user = await activeUser(h, "alice");
    const { value, token } = await make(user);
    h.advance(11 * 60_000);
    const refused = await user.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${token.id}`,
    );
    const passkey = await user.client.req(
      "DELETE",
      `/api/me/passkeys/${crypto.randomUUID()}`,
    );
    expect(passkey.status).toBe(403);
    expect([refused.status, refused.body]).toEqual([
      passkey.status,
      passkey.body,
    ]);
    expect(refused.body.error.code).toBe("reauth-required");
    expect((await resolve(value))?.token.id).toBe(token.id);
    const audit = await h.db.query(
      "SELECT 1 FROM audit_log WHERE action = 'mcp-token.revoked'",
    );
    expect(audit).toHaveLength(0);

    await reauth(h, user);
    const reply = await user.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${token.id}`,
    );
    expect(reply.status).toBe(204);
    expect(await resolve(value)).toBeUndefined();
  });

  test("stops the token that worked before, and only that one", async () => {
    const user = await activeUser(h, "alice");
    const one = await make(user, { name: "one", scope: "read" });
    const two = await make(user, { name: "two", scope: "send" });
    expect(await resolve(one.value)).toBeDefined();
    const reply = await user.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${one.token.id}`,
    );
    expect(reply.status).toBe(204);
    expect(await resolve(one.value)).toBeUndefined();
    expect((await resolve(two.value))?.token.id).toBe(two.token.id);
    const list = await user.client.req("GET", "/api/me/mcp-tokens");
    expect(list.body.tokens.map((t: { id: string }) => t.id)).toEqual([
      two.token.id,
    ]);
    // A second revoke finds no live token.
    expect(
      (await user.client.req("DELETE", `/api/me/mcp-tokens/${one.token.id}`))
        .status,
    ).toBe(404);
  });

  test("a user cannot list or revoke another user's token", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const bobs = await make(bob);
    expect(
      (await alice.client.req("GET", "/api/me/mcp-tokens")).body.tokens,
    ).toEqual([]);
    const theirs = await alice.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${bobs.token.id}`,
    );
    const missing = await alice.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${crypto.randomUUID()}`,
    );
    expect([theirs.status, theirs.body]).toEqual([
      missing.status,
      missing.body,
    ]);
    expect(theirs.status).toBe(404);
    expect((await resolve(bobs.value))?.user.username).toBe("bob");
    expect(
      (await bob.client.req("GET", "/api/me/mcp-tokens")).body.tokens,
    ).toHaveLength(1);
  });

  test("a password change and a second-factor reset do not revoke tokens (#509 Q2 C)", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    const user = await activeUser(h, "alice");
    const { value } = await make(user);
    const changed = await user.client.req("PUT", "/api/me/password", {
      currentPassword: PASSWORD,
      newPassword: "a brand new long password",
    });
    expect(changed.status).toBe(204);
    expect(await resolve(value)).toBeDefined();
    await reauth(h, admin);
    const reset = await admin.client.req(
      "POST",
      `/api/admin/users/${user.id}/reset-second-factor`,
      {},
    );
    expect(reset.status).toBe(204);
    expect(await resolve(value)).toBeDefined();
  });
});

describe("a token is not a session", () => {
  test("the browser API refuses a Bearer MCP token", async () => {
    const user = await activeUser(h, "alice");
    const { value } = await make(user, { name: "s", scope: "send" });
    const bearer = new Client(h);
    const headers = { authorization: `Bearer ${value}` };
    for (const path of ["/api/session", "/api/me/mcp-tokens"]) {
      const reply = await bearer.req("GET", path, undefined, { headers });
      expect([path, reply.status]).toEqual([path, 401]);
    }
    const create = await bearer.req(
      "POST",
      "/api/me/mcp-tokens",
      { name: "x", scope: "send" },
      { headers },
    );
    expect(create.status).not.toBe(201);
    const password = await bearer.req(
      "PUT",
      "/api/me/password",
      { currentPassword: PASSWORD, newPassword: "a brand new long password" },
      { headers, origin: WEB_ORIGIN },
    );
    expect(password.status).not.toBe(204);
    expect(await h.db.query("SELECT 1 FROM mcp_tokens")).toHaveLength(1);
  });
});

describe("audit and logs", () => {
  test("each create and revoke writes one audit row, and no value reaches the audit log or the request log", async () => {
    const user = await activeUser(h, "alice");
    const { value, token } = await make(user, {
      name: "orchestrator",
      scope: "send",
    });
    await resolve(value);
    await user.client.req("DELETE", `/api/me/mcp-tokens/${token.id}`);
    await user.client.req("DELETE", `/api/me/mcp-tokens/${token.id}`);
    const rows = await h.db.query<{
      action: string;
      actor_user_id: string;
      subject_user_id: string;
      details: unknown;
    }>(
      "SELECT action, actor_user_id, subject_user_id, details FROM audit_log WHERE action LIKE 'mcp-token.%' ORDER BY id",
    );
    const details = { tokenId: token.id, name: "orchestrator", scope: "send" };
    expect(
      rows.map((row) => [
        row.action,
        row.actor_user_id,
        row.subject_user_id,
        typeof row.details === "string" ? JSON.parse(row.details) : row.details,
      ]),
    ).toEqual([
      ["mcp-token.created", user.id, user.id, details],
      ["mcp-token.revoked", user.id, user.id, details],
    ]);
    const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    expect(audit).not.toContain(value.slice(7));
    const logs = h.lines.join("\n");
    expect(logs).toContain('"route":"/api/me/mcp-tokens"');
    expect(logs).toContain('"route":"/api/me/mcp-tokens/:id"');
    expect(logs).not.toContain(value.slice(7));
    expect(logs).not.toContain(token.id);
  });

  test("the logger masks a value that looks like an MCP token", () => {
    const value = `hd_mcp_${"a-b_".repeat(10)}abc`;
    h.app.services.log.error("failed", { note: `bad ${value} end` });
    const note = JSON.parse(h.lines.at(-1) as string).note;
    expect(note).toBe("bad [redacted] end");
  });
});
