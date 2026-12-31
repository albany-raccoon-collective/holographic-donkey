import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdminAutoUpdateResponseSchema,
  AdminHostListResponseSchema,
  AdminInviteListResponseSchema,
  AdminUserListResponseSchema,
  AnthropicCredentialResponseSchema,
  AuthResultSchema,
  CreateInviteResponseSchema,
  CreateMcpTokenResponseSchema,
  CsrfResponseSchema,
  DefaultEffortResponseSchema,
  DefaultModelResponseSchema,
  ErrorBodySchema,
  FactorAddedSchema,
  InviteResponseSchema,
  McpTokenListResponseSchema,
  PasskeyAddedSchema,
  PasskeyOptionsResponseSchema,
  PutDefaultModelResponseSchema,
  ReauthResponseSchema,
  RecoveryCodesResponseSchema,
  RecoveryLoginResponseSchema,
  SecondFactorStatusSchema,
  SessionListResponseSchema,
  SessionSchema,
  SetMaxConcurrentTurnsResponseSchema,
  TotpSetupResponseSchema,
  UsageResponseSchema,
} from "@holographic-donkey/protocol";
import type { z } from "zod";
import {
  type ActiveUser,
  activeUser,
  addHost,
  Client,
  connectHost,
  type Harness,
  PASSWORD,
  reauth,
  startServer,
  totp,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { SoftPasskey } from "./test/soft-passkey.ts";

// The responses of the login, session, invite, second-factor, account, MCP
// token, and admin routes, and the error body, parse with the shared strict
// schemas (#627). A missing or an extra field fails the parse.

let h: Harness;

/** Parses a reply body with a schema, after a check of its status. */
function parsed<T extends z.ZodType>(
  reply: { status: number; body: unknown },
  status: number,
  schema: T,
): z.output<T> {
  expect(reply.status).toBe(status);
  return schema.parse(reply.body);
}

/** A browser with no session and a CSRF token. */
async function guest(): Promise<Client> {
  const client = new Client(h);
  parsed(await client.req("GET", "/api/auth/csrf"), 200, CsrfResponseSchema);
  return client;
}

async function passwordLogin(client: Client, username: string) {
  return parsed(
    await client.req("POST", "/api/auth/login", {
      username,
      password: PASSWORD,
    }),
    200,
    AuthResultSchema,
  );
}

const REPO = "scratch-org/scratch-repo";

/** A queued turn of `user` on a new thread, with usage billed to it. */
async function threadWithUsage(user: ActiveUser): Promise<string> {
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await user.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await reauth(h, user);
  const credential = await user.client.req(
    "PUT",
    "/api/me/anthropic-credential",
    { kind: "api-key", value: "sk-ant-api03-test-not-real" },
  );
  expect(credential.status).toBe(200);
  const project = await user.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const thread = await user.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
  });
  expect(thread.status).toBe(201);
  const threadId = thread.body.thread.id as string;
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Hi" },
  );
  expect(sent.status).toBe(202);
  await h.db.query(
    `INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens)
     VALUES ($1, $2, 7, 11)`,
    [turnId, user.id],
  );
  return threadId;
}

describe("API shapes, stage 3 (#627)", () => {
  // The shared server only for the tests in this describe. The auto-update
  // test below starts its own server and does not wait for this one (#1101).
  beforeEach(async () => {
    h = await startServer();
  });
  afterEach(() => h.close());

  test("login, session, recovery, and reauth responses parse with the shared strict schemas", async () => {
    const alice = await activeUser(h, "alice");
    const client = await guest();
    expect((await passwordLogin(client, "alice")).stage).toBe("second-factor");
    // A login with a password is not a recent authentication.
    const half = parsed(
      await client.req("GET", "/api/session"),
      200,
      SessionSchema,
    );
    expect(half.stage).toBe("second-factor");
    expect(half.reauthUntil).toBeNull();

    h.advance(30_000);
    const totpLogin = parsed(
      await client.req("POST", "/api/auth/second-factor/totp", {
        code: await totp(h, alice.totpSecret),
      }),
      200,
      AuthResultSchema,
    );
    expect(totpLogin.stage).toBe("active");
    const session = parsed(
      await client.req("GET", "/api/session"),
      200,
      SessionSchema,
    );
    expect(session.user.username).toBe("alice");
    expect(session.reauthUntil).toBeString();

    const other = await guest();
    await passwordLogin(other, "alice");
    const recovered = parsed(
      await other.req("POST", "/api/auth/second-factor/recovery", {
        code: alice.recoveryCodes[0],
      }),
      200,
      RecoveryLoginResponseSchema,
    );
    expect(recovered.recoveryCodesLeft).toBe(9);

    h.advance(30_000);
    const again = parsed(
      await alice.client.req("POST", "/api/auth/reauth", {
        totpCode: await totp(h, alice.totpSecret),
      }),
      200,
      ReauthResponseSchema,
    );
    expect(Date.parse(again.reauthUntil)).toBeGreaterThan(h.clock.t);
  });

  test("passkey, TOTP, and recovery code responses parse with the shared strict schemas", async () => {
    const alice = await activeUser(h, "alice");
    await reauth(h, alice);
    const key = await SoftPasskey.create(WEB_ORIGIN);
    const creation = parsed(
      await alice.client.req("POST", "/api/me/passkeys/options", {}),
      200,
      PasskeyOptionsResponseSchema,
    );
    const added = parsed(
      await alice.client.req("POST", "/api/me/passkeys", {
        response: await key.register(creation.options as never),
        name: "laptop",
      }),
      201,
      PasskeyAddedSchema,
    );
    // Not the first second factor: no recovery codes, and the same stage.
    expect(added.recoveryCodes).toBeUndefined();
    expect(added.stage).toBe("active");
    expect(added.passkey.lastUsedAt).toBeNull();

    const client = await guest();
    const request = parsed(
      await client.req("POST", "/api/auth/passkey/options", {}),
      200,
      PasskeyOptionsResponseSchema,
    );
    const signedIn = parsed(
      await client.req("POST", "/api/auth/passkey", {
        response: await key.authenticate(request.options as never),
      }),
      200,
      AuthResultSchema,
    );
    expect(signedIn.stage).toBe("active");

    const status = parsed(
      await alice.client.req("GET", "/api/me/second-factors"),
      200,
      SecondFactorStatusSchema,
    );
    expect(status.totp).toBe(true);
    expect(status.passkeys[0]?.lastUsedAt).toBeString();

    const setup = parsed(
      await alice.client.req("POST", "/api/me/totp/setup", {}),
      200,
      TotpSetupResponseSchema,
    );
    h.advance(30_000);
    const confirmed = parsed(
      await alice.client.req("POST", "/api/me/totp/confirm", {
        code: await totp(h, setup.secret),
      }),
      200,
      FactorAddedSchema,
    );
    expect(confirmed.recoveryCodes).toBeUndefined();

    const codes = parsed(
      await alice.client.req("POST", "/api/me/recovery-codes", {}),
      200,
      RecoveryCodesResponseSchema,
    );
    expect(codes.recoveryCodes).toHaveLength(10);
  });

  test("invite and enroll responses parse with the shared strict schemas", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    await reauth(h, admin);
    const { invite } = parsed(
      await admin.client.req("POST", "/api/admin/invites", {}),
      201,
      CreateInviteResponseSchema,
    );
    const token = new URL(invite.url).pathname.split("/").at(-1) as string;
    const open = parsed(
      await admin.client.req("GET", "/api/admin/invites"),
      200,
      AdminInviteListResponseSchema,
    );
    expect(open.invites[0]?.usedAt).toBeNull();
    expect(open.invites[0]?.usedByUserId).toBeNull();

    const client = await guest();
    parsed(
      await client.req("GET", `/api/invites/${token}`),
      200,
      InviteResponseSchema,
    );
    const accepted = parsed(
      await client.req("POST", `/api/invites/${token}/accept`, {
        username: "carol",
        displayName: "Carol",
        password: PASSWORD,
      }),
      201,
      AuthResultSchema,
    );
    expect(accepted.stage).toBe("enroll");
    const none = parsed(
      await client.req("GET", "/api/me/second-factors"),
      200,
      SecondFactorStatusSchema,
    );
    expect(none).toEqual({ totp: false, passkeys: [], recoveryCodesLeft: 0 });
    const setup = parsed(
      await client.req("POST", "/api/me/totp/setup", {}),
      200,
      TotpSetupResponseSchema,
    );
    // The first second factor gives recovery codes and the active stage.
    const first = parsed(
      await client.req("POST", "/api/me/totp/confirm", {
        code: await totp(h, setup.secret),
      }),
      200,
      FactorAddedSchema,
    );
    expect(first.recoveryCodes).toHaveLength(10);
    expect(first.stage).toBe("active");

    const used = parsed(
      await admin.client.req("GET", "/api/admin/invites"),
      200,
      AdminInviteListResponseSchema,
    );
    expect(used.invites[0]?.usedAt).toBeString();
    expect(used.invites[0]?.usedByUserId).toBe(accepted.user.id);
  });

  test("account and MCP token responses parse with the shared strict schemas", async () => {
    const alice = await activeUser(h, "alice");
    const sessions = parsed(
      await alice.client.req("GET", "/api/me/sessions"),
      200,
      SessionListResponseSchema,
    );
    expect(sessions.sessions[0]?.current).toBe(true);

    const noCredential = parsed(
      await alice.client.req("GET", "/api/me/anthropic-credential"),
      200,
      AnthropicCredentialResponseSchema,
    );
    expect(noCredential.credential).toBeNull();

    const model = parsed(
      await alice.client.req("GET", "/api/me/default-model"),
      200,
      DefaultModelResponseSchema,
    );
    expect(model).toEqual({ defaultModel: null, observedDefaultModel: null });
    parsed(
      await alice.client.req("PUT", "/api/me/default-model", {
        defaultModel: "opus",
      }),
      200,
      PutDefaultModelResponseSchema,
    );
    parsed(
      await alice.client.req("GET", "/api/me/default-model"),
      200,
      DefaultModelResponseSchema,
    );
    parsed(
      await alice.client.req("GET", "/api/me/default-effort"),
      200,
      DefaultEffortResponseSchema,
    );
    parsed(
      await alice.client.req("PUT", "/api/me/default-effort", {
        defaultEffort: "high",
      }),
      200,
      DefaultEffortResponseSchema,
    );

    await reauth(h, alice);
    const created = parsed(
      await alice.client.req("POST", "/api/me/mcp-tokens", {
        name: "laptop",
        scope: "read",
      }),
      201,
      CreateMcpTokenResponseSchema,
    );
    expect(created.token.lastUsedAt).toBeNull();
    const tokens = parsed(
      await alice.client.req("GET", "/api/me/mcp-tokens"),
      200,
      McpTokenListResponseSchema,
    );
    expect(tokens.tokens.map((t) => t.id)).toEqual([created.token.id]);

    const empty = parsed(
      await alice.client.req("GET", "/api/me/usage"),
      200,
      UsageResponseSchema,
    );
    expect(empty.byThread).toEqual([]);
    const threadId = await threadWithUsage(alice);
    const credential = parsed(
      await alice.client.req("GET", "/api/me/anthropic-credential"),
      200,
      AnthropicCredentialResponseSchema,
    );
    expect(credential.credential?.kind).toBe("api-key");
    const usage = parsed(
      await alice.client.req("GET", "/api/me/usage"),
      200,
      UsageResponseSchema,
    );
    expect(usage.byThread).toEqual([
      {
        threadId,
        title: "New thread",
        state: "open",
        usage: {
          inputTokens: 7,
          outputTokens: 11,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
      },
    ]);
  });

  test("admin responses parse with the shared strict schemas", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    const bob = await activeUser(h, "bob");
    await reauth(h, admin);
    const users = parsed(
      await admin.client.req("GET", "/api/admin/users"),
      200,
      AdminUserListResponseSchema,
    );
    expect(users.users.map((u) => u.username)).toEqual(["admin", "bob"]);
    const path = `/api/admin/users/${bob.id}/max-concurrent-turns`;
    const cap = parsed(
      await admin.client.req("PUT", path, { maxConcurrentTurns: 3 }),
      200,
      SetMaxConcurrentTurnsResponseSchema,
    );
    expect(cap.maxConcurrentTurns).toBe(3);
    parsed(
      await admin.client.req("PUT", path, { maxConcurrentTurns: null }),
      200,
      SetMaxConcurrentTurnsResponseSchema,
    );
    const withCap = parsed(
      await admin.client.req("GET", "/api/admin/users"),
      200,
      AdminUserListResponseSchema,
    );
    expect(withCap.users[1]?.maxConcurrentTurns).toBeNull();

    await addHost(h, "host-idle");
    await connectHost(h, "host-live", {
      host: {
        capacity: {
          cpus: { total: 8, free: 5 },
          memoryMiB: { total: 16384, free: 8192 },
          diskGiB: { total: 100, free: 60 },
          gpus: [],
        },
      },
    });
    await until(async () => {
      const rows = await h.db.query<{ capacity: unknown }>(
        "SELECT capacity FROM hosts WHERE id = 'host-live'",
      );
      return rows[0]?.capacity != null;
    });
    const hosts = parsed(
      await admin.client.req("GET", "/api/admin/hosts"),
      200,
      AdminHostListResponseSchema,
    );
    expect(hosts.hosts.map((host) => [host.id, host.connected])).toEqual([
      ["host-idle", false],
      ["host-live", true],
    ]);
    expect(hosts.hosts[0]?.capacity).toBeNull();
    expect(hosts.hosts[1]?.capacity?.cpus).toEqual({ total: 8, free: 5 });

    const unknown = parsed(
      await admin.client.req("GET", "/api/admin/auto-update"),
      200,
      AdminAutoUpdateResponseSchema,
    );
    expect(unknown.autoUpdate).toBeNull();
  });

  test("error responses parse with the shared strict error body", async () => {
    const alice = await activeUser(h, "alice");
    const invalid = parsed(
      await alice.client.req("PUT", "/api/me/default-model", {
        defaultModel: "gpt",
      }),
      400,
      ErrorBodySchema,
    );
    expect(invalid.error.code).toBe("invalid-request");
    expect(invalid.error.issues?.[0]?.path).toEqual(["defaultModel"]);

    const missing = parsed(
      await alice.client.req("DELETE", "/api/me/sessions/nope"),
      404,
      ErrorBodySchema,
    );
    expect(missing.error).toEqual({
      code: "not-found",
      message: "Not found.",
    });
    parsed(
      await new Client(h).req("GET", "/api/session"),
      401,
      ErrorBodySchema,
    );
    // Past the reauth window, a sensitive action needs a new one.
    h.advance(11 * 60 * 1000);
    const stale = parsed(
      await alice.client.req("POST", "/api/me/recovery-codes", {}),
      403,
      ErrorBodySchema,
    );
    expect(stale.error.code).toBe("reauth-required");

    // Wrong codes count against the account's second factor, and the
    // seventh try waits.
    const wrong =
      (await totp(h, alice.totpSecret)) === "000000" ? "111111" : "000000";
    let limited: z.output<typeof ErrorBodySchema> | undefined;
    for (let i = 0; i < 7 && !limited; i++) {
      const reply = await alice.client.req("POST", "/api/auth/reauth", {
        totpCode: wrong,
      });
      const body = ErrorBodySchema.parse(reply.body);
      if (reply.status === 429) limited = body;
      else expect(body.error.code).toBe("invalid-credentials");
    }
    expect(limited?.error.code).toBe("rate-limited");
    expect(limited?.error.retryAfterSeconds).toBeGreaterThan(0);
  });
});

// Not in the describe above: this test owns its harness, so it does not
// start the shared one (#1101).
test("the auto-update state parses with the shared strict schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hd-auto-update-shape-"));
  try {
    const file = join(dir, "auto-update.json");
    writeFileSync(
      file,
      JSON.stringify({
        on: false,
        lastCheck: "2026-12-15T03:50:02Z",
        lastResult: "failed: the update failed.",
        failed: { at: "2026-12-15T03:51:31Z", reason: "No answer." },
        // A field that a newer script adds is dropped.
        extra: true,
      }),
    );
    // This test owns its harness and closes it after its last call, so a
    // late call after a timeout cannot get "Test database is closed" (#793).
    const own = await startServer({ autoUpdateStatusFile: file });
    try {
      const admin = await activeUser(own, "admin", { admin: true });
      await reauth(own, admin);
      const state = parsed(
        await admin.client.req("GET", "/api/admin/auto-update"),
        200,
        AdminAutoUpdateResponseSchema,
      );
      expect(state.autoUpdate?.failed?.reason).toBe("No answer.");
    } finally {
      await own.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
