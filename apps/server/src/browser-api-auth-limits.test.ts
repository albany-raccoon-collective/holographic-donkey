import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  activeUser,
  Client,
  type Harness,
  PASSWORD,
  type Reply,
  reauth,
  startServer,
  totp,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { SoftPasskey } from "./test/soft-passkey.ts";

// The limits in the shared auth request schemas (#643). Each test sends a
// request through the real route. A refused request gets 400
// `invalid-request`; if the limit is one step weaker, the request gets past
// the schema and the route gives another answer.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

/** Checks a 400 `invalid-request`, with an issue at `path` if it is given. */
function refused(reply: Reply, path?: string[]): void {
  expect(reply.status).toBe(400);
  expect(reply.body.error.code).toBe("invalid-request");
  if (path) {
    const paths = reply.body.error.issues.map(
      (issue: { path: string[] }) => issue.path,
    );
    expect(paths).toContainEqual(path);
  }
}

/** A browser with no session and a CSRF token. */
async function guest(): Promise<Client> {
  const client = new Client(h);
  expect((await client.req("GET", "/api/auth/csrf")).status).toBe(200);
  return client;
}

/** A browser after the password step of the login of `alice`. */
async function halfLoggedIn(): Promise<Client> {
  const client = await guest();
  const login = await client.req("POST", "/api/auth/login", {
    username: "alice",
    password: PASSWORD,
  });
  expect(login.status).toBe(200);
  expect(login.body.stage).toBe("second-factor");
  return client;
}

/** A new invite token from a new admin. */
async function inviteToken(): Promise<string> {
  const admin = await activeUser(h, "admin", { admin: true });
  await reauth(h, admin);
  const created = await admin.client.req("POST", "/api/admin/invites", {});
  expect(created.status).toBe(201);
  return new URL(created.body.invite.url).pathname.split("/").at(-1) as string;
}

describe("auth request limits (#643)", () => {
  test("login refuses a username of 65 characters, and takes 64", async () => {
    const client = await guest();
    refused(
      await client.req("POST", "/api/auth/login", {
        username: "a".repeat(65),
        password: PASSWORD,
      }),
      ["username"],
    );
    const at = await client.req("POST", "/api/auth/login", {
      username: "a".repeat(64),
      password: PASSWORD,
    });
    expect(at.status).toBe(401);
    expect(at.body.error.code).toBe("invalid-credentials");
  });

  test("reauth refuses a password with an extra field", async () => {
    const alice = await activeUser(h, "alice");
    h.advance(30_000);
    const code = await totp(h, alice.totpSecret);
    // The password is correct. Only the strict branch refuses the body.
    for (const extra of [{ totpCode: code }, { other: "x" }]) {
      const reply = await alice.client.req("POST", "/api/auth/reauth", {
        password: PASSWORD,
        ...extra,
      });
      refused(reply);
    }
    const ok = await alice.client.req("POST", "/api/auth/reauth", {
      password: PASSWORD,
    });
    expect(ok.status).toBe(200);
  });

  test("TOTP routes refuse a code of 17 characters, and take 16", async () => {
    const alice = await activeUser(h, "alice");
    const long = "1".repeat(17);
    const at = "1".repeat(16);
    /** The answer of a code that gets past the schema and does not match. */
    const notMatched = (reply: Reply) => {
      expect(reply.status).toBe(401);
      expect(reply.body.error.code).toBe("invalid-credentials");
    };
    const client = await halfLoggedIn();
    refused(
      await client.req("POST", "/api/auth/second-factor/totp", { code: long }),
      ["code"],
    );
    notMatched(
      await client.req("POST", "/api/auth/second-factor/totp", { code: at }),
    );

    refused(
      await alice.client.req("POST", "/api/auth/reauth", { totpCode: long }),
    );
    notMatched(
      await alice.client.req("POST", "/api/auth/reauth", { totpCode: at }),
    );

    await reauth(h, alice);
    expect(
      (await alice.client.req("POST", "/api/me/totp/setup", {})).status,
    ).toBe(200);
    refused(
      await alice.client.req("POST", "/api/me/totp/confirm", { code: long }),
      ["code"],
    );
    notMatched(
      await alice.client.req("POST", "/api/me/totp/confirm", { code: at }),
    );
  });

  test("the Anthropic credential is stored trimmed", async () => {
    const alice = await activeUser(h, "alice");
    await reauth(h, alice);
    const value = "sk-ant-api03-test-not-real";
    const reply = await alice.client.req(
      "PUT",
      "/api/me/anthropic-credential",
      {
        kind: "api-key",
        value: `  \n${value} \t `,
      },
    );
    expect(reply.status).toBe(200);
    expect(reply.body.credential.last4).toBe("real");
    const [row] = await h.db.query<{ value_sealed: string; last4: string }>(
      "SELECT value_sealed, last4 FROM anthropic_credentials WHERE user_id = $1",
      [alice.id],
    );
    expect(row?.last4).toBe("real");
    expect(
      await h.app.services.box.open(
        row?.value_sealed as string,
        `anthropic:${alice.id}`,
      ),
    ).toBe(value);
    // The minimum length counts the trimmed value.
    refused(
      await alice.client.req("PUT", "/api/me/anthropic-credential", {
        kind: "api-key",
        value: "   1234567   ",
      }),
      ["value"],
    );
  });

  test("the turn cap refuses 101, and takes 100", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    const alice = await activeUser(h, "alice");
    const path = `/api/admin/users/${alice.id}/max-concurrent-turns`;
    refused(await admin.client.req("PUT", path, { maxConcurrentTurns: 101 }), [
      "maxConcurrentTurns",
    ]);
    const cap = () =>
      h.db.query<{ max_concurrent_turns: number | null }>(
        "SELECT max_concurrent_turns FROM users WHERE id = $1",
        [alice.id],
      );
    expect((await cap())[0]?.max_concurrent_turns).toBeNull();
    const at = await admin.client.req("PUT", path, { maxConcurrentTurns: 100 });
    expect(at.status).toBe(200);
    expect((await cap())[0]?.max_concurrent_turns).toBe(100);
  });

  test("invite accept refuses a password of 1025 characters", async () => {
    const token = await inviteToken();
    const client = await guest();
    const accept = (password: string) =>
      client.req("POST", `/api/invites/${token}/accept`, {
        username: "carol",
        displayName: "Carol",
        password,
      });
    refused(await accept("a".repeat(1025)), ["password"]);
    // 1024 gets past the schema, and the length check refuses it.
    const at = await accept("a".repeat(1024));
    expect(at.status).toBe(400);
    expect(at.body.error.code).toBe("weak-password");
    expect(
      await h.db.query("SELECT 1 FROM users WHERE username = 'carol'"),
    ).toHaveLength(0);
  });

  test("invite accept stores the display name trimmed", async () => {
    const token = await inviteToken();
    const client = await guest();
    const reply = await client.req("POST", `/api/invites/${token}/accept`, {
      username: "carol",
      displayName: "  Carol \t",
      password: PASSWORD,
    });
    expect(reply.status).toBe(201);
    expect(reply.body.user.displayName).toBe("Carol");
    const [row] = await h.db.query<{ display_name: string }>(
      "SELECT display_name FROM users WHERE username = 'carol'",
    );
    expect(row?.display_name).toBe("Carol");
  });

  test("password change refuses an empty current password", async () => {
    const alice = await activeUser(h, "alice");
    const reply = await alice.client.req("PUT", "/api/me/password", {
      currentPassword: "",
      newPassword: "a new password that is long enough",
    });
    refused(reply, ["currentPassword"]);
  });

  test("a new passkey's name is stored trimmed", async () => {
    const alice = await activeUser(h, "alice");
    await reauth(h, alice);
    const key = await SoftPasskey.create(WEB_ORIGIN);
    const options = await alice.client.req(
      "POST",
      "/api/me/passkeys/options",
      {},
    );
    expect(options.status).toBe(200);
    const added = await alice.client.req("POST", "/api/me/passkeys", {
      response: await key.register(options.body.options),
      name: " \tlaptop  ",
    });
    expect(added.status).toBe(201);
    expect(added.body.passkey.name).toBe("laptop");
    const status = await alice.client.req("GET", "/api/me/second-factors");
    expect(status.body.passkeys.map((p: { name: string }) => p.name)).toEqual([
      "laptop",
    ]);
  });
});
