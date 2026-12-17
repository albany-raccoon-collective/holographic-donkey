import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ENV_TOTAL_MAX_BYTES,
  ENV_VALUE_MAX_BYTES,
  type EnvAnswer,
  portalUrlFor,
  RESERVED_ENV_NAME_PREFIXES,
  RESERVED_ENV_NAMES,
} from "@holographic-donkey/protocol";
import { SECRETS_TOO_LARGE, SECRETS_TOO_LARGE_NOTICE } from "./secrets.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  createUser,
  type Harness,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";
// Test values only. Each one has characters that need care in a file.
const PROJECT_VALUE = "probe-project-value-not-real";
const PERSONAL_VALUE = "probe-personal 'value' \"not\" $real\n`line2`";
const BOB_VALUE = "probe-bob-value-not-real";

async function project(user: ActiveUser) {
  h.github.reach.set(`${user.id}-gh`, [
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
    `/api/github/callback?code=${user.id}-gh-oauthcode&state=${state}`,
  );
  const reply = await user.client.req("POST", "/api/projects", { repo: REPO });
  expect(reply.status).toBe(201);
  return reply.body.project.id as string;
}

const put = (user: ActiveUser, path: string, value: unknown) =>
  user.client.req("PUT", path, { value });

describe("secrets API", () => {
  test("values never come back, are sealed to their row and name, and need reauth to change", async () => {
    const alice = await activeUser(h, "alice");
    const projectId = await project(alice);
    const saved = await put(alice, "/api/me/secrets/NPM_TOKEN", PERSONAL_VALUE);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({
      secret: { name: "NPM_TOKEN", updatedAt: expect.any(String) },
    });
    const projectSaved = await put(
      alice,
      `/api/projects/${projectId}/secrets/NPM_TOKEN`,
      PROJECT_VALUE,
    );
    expect(projectSaved.status).toBe(200);

    const mine = await alice.client.req("GET", "/api/me/secrets");
    expect(mine.body).toEqual({
      secrets: [
        {
          name: "NPM_TOKEN",
          updatedAt: saved.body.secret.updatedAt,
          reserved: false,
        },
      ],
    });
    const theirs = await alice.client.req(
      "GET",
      `/api/projects/${projectId}/secrets`,
    );
    expect(theirs.body.secrets.map((x: { name: string }) => x.name)).toEqual([
      "NPM_TOKEN",
    ]);
    for (const reply of [saved, projectSaved, mine, theirs]) {
      expect(JSON.stringify(reply.body)).not.toContain("probe-");
    }

    const rows = await h.db.query<{
      scope: string;
      owner_id: string;
      value_sealed: string;
    }>("SELECT scope, owner_id, value_sealed FROM secrets ORDER BY scope");
    expect(rows.map((row) => [row.scope, row.owner_id])).toEqual([
      ["project", projectId],
      ["user", alice.id],
    ]);
    const box = h.app.services.box;
    const personal = rows[1]?.value_sealed as string;
    expect(personal).not.toContain("probe");
    expect(await box.open(personal, `secret:user:${alice.id}:NPM_TOKEN`)).toBe(
      PERSONAL_VALUE,
    );
    // The same sealed value under another name, owner, or scope does not open.
    for (const context of [
      `secret:user:${alice.id}:OTHER`,
      `secret:user:${projectId}:NPM_TOKEN`,
      `secret:project:${alice.id}:NPM_TOKEN`,
    ]) {
      await expect(box.open(personal, context)).rejects.toThrow();
    }

    // Changes need a recent authentication.
    h.advance(11 * 60 * 1000);
    for (const reply of [
      await put(alice, "/api/me/secrets/NPM_TOKEN", "probe-new-value"),
      await alice.client.req("DELETE", "/api/me/secrets/NPM_TOKEN"),
      await put(alice, `/api/projects/${projectId}/secrets/X`, "probe-x"),
      await alice.client.req(
        "DELETE",
        `/api/projects/${projectId}/secrets/NPM_TOKEN`,
      ),
    ]) {
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe("reauth-required");
    }
    expect((await alice.client.req("GET", "/api/me/secrets")).status).toBe(200);

    await reauth(h, alice);
    expect(
      (await alice.client.req("DELETE", "/api/me/secrets/NPM_TOKEN")).status,
    ).toBe(204);
    expect(
      (await alice.client.req("DELETE", "/api/me/secrets/NPM_TOKEN")).status,
    ).toBe(404);
    expect(
      (
        await alice.client.req(
          "DELETE",
          `/api/projects/${projectId}/secrets/NPM_TOKEN`,
        )
      ).status,
    ).toBe(204);
    expect((await alice.client.req("GET", "/api/me/secrets")).body).toEqual({
      secrets: [],
    });

    const audit = await h.db.query<{
      action: string;
      actor_user_id: string;
      details: unknown;
    }>(
      "SELECT action, actor_user_id, details FROM audit_log WHERE action LIKE 'secret.%' ORDER BY id",
    );
    expect(audit).toEqual([
      {
        action: "secret.changed",
        actor_user_id: alice.id,
        details: { scope: "user", name: "NPM_TOKEN" },
      },
      {
        action: "secret.changed",
        actor_user_id: alice.id,
        details: { scope: "project", name: "NPM_TOKEN" },
      },
      {
        action: "secret.removed",
        actor_user_id: alice.id,
        details: { scope: "user", name: "NPM_TOKEN" },
      },
      {
        action: "secret.removed",
        actor_user_id: alice.id,
        details: { scope: "project", name: "NPM_TOKEN" },
      },
    ]);
  });

  test("only the project's owner reaches its secrets", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const projectId = await project(alice);
    await put(alice, `/api/projects/${projectId}/secrets/TOKEN`, PROJECT_VALUE);
    const path = `/api/projects/${projectId}/secrets`;
    for (const reply of [
      await bob.client.req("GET", path),
      await put(bob, `${path}/TOKEN`, "probe-bob-overwrite"),
      await put(bob, `${path}/NEW`, "probe-bob-new"),
      await bob.client.req("DELETE", `${path}/TOKEN`),
      await alice.client.req("GET", "/api/projects/no-such-project/secrets"),
    ]) {
      expect(reply.status).toBe(404);
      expect(reply.body.error.code).toBe("not-found");
    }
    expect(
      (await h.db.query("SELECT name FROM secrets")).map((row) => row.name),
    ).toEqual(["TOKEN"]);
  });

  test("lists sort names in code point order (#108)", async () => {
    // PGlite's database collation is C. An ICU collation, as on an install
    // with a language locale, sorts these names as _a, b, B.
    await h.db.query(
      `ALTER TABLE secrets ALTER COLUMN name TYPE text COLLATE "unicode"`,
    );
    const alice = await activeUser(h, "alice");
    const projectId = await project(alice);
    for (const path of [
      "/api/me/secrets",
      `/api/projects/${projectId}/secrets`,
    ]) {
      for (const name of ["b", "_a", "B"]) {
        expect(
          (await put(alice, `${path}/${name}`, PROJECT_VALUE)).status,
        ).toBe(200);
      }
      const listed = await alice.client.req("GET", path);
      expect(
        listed.body.secrets.map((secret: { name: string }) => secret.name),
      ).toEqual(["B", "_a", "b"]);
    }
  });

  test("names and values are checked, and a scope holds at most 100 secrets", async () => {
    const alice = await activeUser(h, "alice");
    const projectId = await project(alice);
    for (const name of ["1ABC", "A-B", "A%20B", `A${"B".repeat(128)}`]) {
      const reply = await put(alice, `/api/me/secrets/${name}`, "probe-ok");
      expect([name, reply.status, reply.body.error.code]).toEqual([
        name,
        400,
        "invalid-name",
      ]);
    }
    for (const name of [
      "HOME",
      "PATH",
      "USER",
      "LOGNAME",
      "SHELL",
      "HD_X",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_X",
      "RANDOM",
      "PS1",
    ]) {
      const reply = await put(alice, `/api/me/secrets/${name}`, "probe-ok");
      expect([name, reply.status, reply.body.error.code]).toEqual([
        name,
        400,
        "reserved-name",
      ]);
    }
    // The message names every reserved name and prefix (#119).
    const message = (await put(alice, "/api/me/secrets/PS1", "probe-ok")).body
      .error.message as string;
    expect(message).toStartWith("The name PS1 is reserved.");
    for (const name of [...RESERVED_ENV_NAMES, ...RESERVED_ENV_NAME_PREFIXES]) {
      expect(message).toContain(name);
    }
    const tooLong = "x".repeat(65_537);
    for (const value of ["", "a\0probe-nul", tooLong, 42, undefined]) {
      const reply = await put(alice, "/api/me/secrets/OK", value);
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe("invalid-value");
      expect(JSON.stringify(reply.body)).not.toContain("probe-nul");
    }
    // The upper limit and a private key with newlines are accepted.
    expect(
      (await put(alice, "/api/me/secrets/OK", "é".repeat(32_768))).status,
    ).toBe(200);
    expect(
      (await put(alice, "/api/me/secrets/KEY", "line1\nline2\n")).status,
    ).toBe(200);
    expect(
      (await put(alice, `/api/me/secrets/_A${"b".repeat(126)}`, "x")).status,
    ).toBe(200);

    for (let i = 0; i < 97; i++) {
      await h.db.query(
        "INSERT INTO secrets (id, scope, owner_id, name, value_sealed, updated_by) VALUES ($1, 'user', $2, $3, 'v1.x.y', $2)",
        [crypto.randomUUID(), alice.id, `FILL_${i}`],
      );
    }
    const full = await put(alice, "/api/me/secrets/ONE_MORE", "probe-101");
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("too-many-secrets");
    // A replace at the limit and another scope still work.
    expect((await put(alice, "/api/me/secrets/KEY", "new")).status).toBe(200);
    expect(
      (await put(alice, `/api/projects/${projectId}/secrets/ONE_MORE`, "x"))
        .status,
    ).toBe(200);
  });

  test("API.md names every reserved name and prefix (#119)", async () => {
    const doc = await Bun.file(new URL("../API.md", import.meta.url)).text();
    const line = doc
      .split("\n")
      .find((x) => x.startsWith("- 400 `reserved-name`"));
    // The first sentence gives the list.
    const list = (line ?? "").split(". ")[0] as string;
    const named = [...list.matchAll(/`([A-Z_0-9]+)`/g)].map((m) => m[1]);
    expect(named).toEqual([
      ...RESERVED_ENV_NAMES,
      ...RESERVED_ENV_NAME_PREFIXES,
    ]);
  });

  test("a project's secrets go with the project, and a user's with the user", async () => {
    const alice = await activeUser(h, "alice");
    const projectId = await project(alice);
    await put(alice, `/api/projects/${projectId}/secrets/P`, PROJECT_VALUE);
    await put(alice, "/api/me/secrets/U", PERSONAL_VALUE);
    const carol = await createUser(h, "carol");
    await h.db.query(
      "INSERT INTO secrets (id, scope, owner_id, name, value_sealed, updated_by) VALUES ($1, 'user', $2, 'C', 'v1.x.y', $2)",
      [crypto.randomUUID(), carol],
    );
    expect(
      (await alice.client.req("DELETE", `/api/projects/${projectId}`)).status,
    ).toBe(204);
    await h.db.query("DELETE FROM users WHERE id = $1", [carol]);
    expect(
      (await h.db.query("SELECT scope, name FROM secrets")).map((row) => [
        row.scope,
        row.name,
      ]),
    ).toEqual([["user", "U"]]);
  });
});

describe("env.request", () => {
  test("gives a husk's host the project's and the creator's secrets, and nothing to anyone else", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    for (const user of [alice, bob]) {
      await user.client.req("PUT", "/api/me/anthropic-credential", {
        kind: "api-key",
        value: `sk-ant-api03-${user.id.slice(0, 8)}secret`,
      });
    }
    const projectId = await project(alice);
    await put(alice, `/api/projects/${projectId}/secrets/SHARED`, "project");
    await put(
      alice,
      `/api/projects/${projectId}/secrets/PROJECT_ONLY`,
      PROJECT_VALUE,
    );
    await put(alice, "/api/me/secrets/SHARED", PERSONAL_VALUE);
    // A member's personal secrets never go to the creator's thread.
    await put(bob, "/api/me/secrets/BOB_ONLY", BOB_VALUE);
    // A reserved name stored before it became reserved is skipped.
    for (const [scope, ownerId, name] of [
      ["user", alice.id, "ANTHROPIC_BASE_URL"],
      ["project", projectId, "PS1"],
    ]) {
      await h.db.query(
        "INSERT INTO secrets (id, scope, owner_id, name, value_sealed, updated_by) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          crypto.randomUUID(),
          scope,
          ownerId,
          name,
          await h.app.services.box.seal(
            "probe-reserved-value-not-real",
            `secret:${scope}:${ownerId}:${name}`,
          ),
          alice.id,
        ],
      );
    }
    const thread = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Secrets",
    });
    const threadId = thread.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${threadId}/members`, {
      username: "bob",
    });

    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Print the secret",
    });
    await until(async () => host.agent.husks.size === 1);
    const [huskId] = [...host.agent.husks.keys()] as string[];

    const answer = await host.agent.requestEnv(huskId as string);
    expect(answer).toEqual({
      ok: true,
      entries: [
        { name: "PROJECT_ONLY", value: PROJECT_VALUE },
        { name: "SHARED", value: PERSONAL_VALUE },
      ],
      portalUrl: `https://${threadId}-p{port}.husks.example-portals.lan/`,
      threadId,
    });

    // The lists mark the reserved secrets, and the user can delete them (#119).
    const marks = async (path: string) =>
      (await alice.client.req("GET", path)).body.secrets.map(
        (x: { name: string; reserved: boolean }) => [x.name, x.reserved],
      );
    const projectPath = `/api/projects/${projectId}/secrets`;
    expect(await marks("/api/me/secrets")).toEqual([
      ["ANTHROPIC_BASE_URL", true],
      ["SHARED", false],
    ]);
    expect(await marks(projectPath)).toEqual([
      ["PROJECT_ONLY", false],
      ["PS1", true],
      ["SHARED", false],
    ]);
    for (const path of [
      "/api/me/secrets/ANTHROPIC_BASE_URL",
      `${projectPath}/PS1`,
    ]) {
      expect((await alice.client.req("DELETE", path)).status).toBe(204);
    }
    expect(await marks("/api/me/secrets")).toEqual([["SHARED", false]]);
    expect(await marks(projectPath)).toEqual([
      ["PROJECT_ONLY", false],
      ["SHARED", false],
    ]);

    // Another host gets the same answer as for a husk that does not exist.
    const other = await connectHost(h, "host-2");
    const notFound: EnvAnswer = {
      ok: false,
      error: { code: "husk-not-found", message: "This host has no such husk." },
    };
    expect(await other.agent.requestEnv(huskId as string)).toEqual(notFound);
    expect(await other.agent.requestEnv("no-such-husk")).toEqual(notFound);

    // A deleted thread's husk gets nothing, also before the host deletes it.
    await h.db.query("UPDATE threads SET deleted_at = now() WHERE id = $1", [
      threadId,
    ]);
    expect(await host.agent.requestEnv(huskId as string)).toEqual(notFound);
    await h.db.query("UPDATE threads SET deleted_at = NULL WHERE id = $1", [
      threadId,
    ]);

    // A sealed value moved to another name does not open.
    await h.db.query(
      "UPDATE secrets SET name = 'MOVED' WHERE scope = 'project' AND name = 'PROJECT_ONLY'",
    );
    expect(await host.agent.requestEnv(huskId as string)).toEqual({
      ok: false,
      error: {
        code: "unavailable",
        message: "The control plane could not read the secrets.",
      },
    });

    for (const state of ["deleted", "failed"]) {
      await h.db.query("UPDATE husks SET state = $2 WHERE id = $1", [
        huskId,
        state,
      ]);
      expect(await host.agent.requestEnv(huskId as string)).toEqual(notFound);
    }

    const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    const redis = h.kvWrites.join("\n");
    const logs = h.lines.join("\n");
    expect(redis).toContain(`spawn:${huskId}`);
    expect(logs).toContain("env request refused");
    for (const value of [
      PROJECT_VALUE,
      PERSONAL_VALUE,
      BOB_VALUE,
      "probe-reserved",
      "probe-personal",
    ]) {
      expect(redis).not.toContain(value);
      expect(logs).not.toContain(value);
      expect(audit).not.toContain(value);
    }
  });
});

describe("portal URL pattern (#162)", () => {
  /** A running husk's env.response and the thread's URL for port 3000. */
  async function huskAnswer(portalDomain: string) {
    await h.close();
    h = await startServer({ portalDomain });
    const alice = await activeUser(h, "alice");
    await alice.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-test-key-not-real",
    });
    const projectId = await project(alice);
    const thread = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Portals",
    });
    const threadId = thread.body.thread.id as string;
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Hello",
    });
    await until(async () => host.agent.husks.size === 1);
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const base = `/api/threads/${threadId}/portals`;
    expect((await alice.client.req("POST", base, { port: 3000 })).status).toBe(
      201,
    );
    const portals = (await alice.client.req("GET", base)).body.portals as {
      port: number;
      url: string;
    }[];
    return {
      threadId,
      answer: await host.agent.requestEnv(huskId as string),
      url: portals.find((p) => p.port === 3000)?.url,
    };
  }

  test("is the thread's portal URL with {port}, for mDNS and DNS mode, from the same rule as the portal links", async () => {
    for (const [portalDomain, domain] of [
      ["local", "local"],
      ["husks.example.lan", "husks.example.lan"],
      ["*.Husks.Example.LAN", "husks.example.lan"],
    ] as const) {
      const { threadId, answer, url } = await huskAnswer(portalDomain);
      const pattern = `https://${threadId}-p{port}.${domain}/`;
      expect(answer).toEqual({
        ok: true,
        entries: [],
        portalUrl: pattern,
        threadId,
      });
      expect(portalUrlFor(pattern, 3000)).toBe(url as string);
    }
  });

  test("is null with portals off and for a domain the schema refuses, and the thread ID stays", async () => {
    const off = await huskAnswer("husks.hd-portals.invalid");
    expect(off.answer).toEqual({
      ok: true,
      entries: [],
      portalUrl: null,
      threadId: off.threadId,
    });
    expect(h.lines.join("\n")).not.toContain("no portal URL pattern");

    // URL gives this host in punycode, so the pattern is not canonical.
    const unicode = await huskAnswer("husks.bücher.example");
    expect(unicode.answer).toEqual({
      ok: true,
      entries: [],
      portalUrl: null,
      threadId: unicode.threadId,
    });
    expect(h.lines.join("\n")).toContain("no portal URL pattern");
  });
});

describe("total cap (#111)", () => {
  test("saves always work; over ENV_TOTAL_MAX_BYTES, the husk gets no entries and members see a notice without a personal size", async () => {
    expect(ENV_TOTAL_MAX_BYTES).toBe(1_048_576);
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    for (const user of [alice, bob]) {
      await user.client.req("PUT", "/api/me/anthropic-credential", {
        kind: "api-key",
        value: `sk-ant-api03-${user.id.slice(0, 8)}secret`,
      });
    }
    const projectId = await project(alice);
    // 4 project and 12 personal secrets with names of 3 bytes. The project
    // secrets are 4 * (3 + 65,536) = 262,156 bytes. The personal secrets are
    // the rest of 1 MiB: 786,420 bytes.
    const full = "p".repeat(ENV_VALUE_MAX_BYTES);
    for (let i = 0; i < 4; i++) {
      const saved = await put(
        alice,
        `/api/projects/${projectId}/secrets/P0${i}`,
        full,
      );
      expect(saved.status).toBe(200);
    }
    const personal = (extra: number) =>
      Array.from({ length: 12 }, (_, i) => ({
        name: `U${String(i).padStart(2, "0")}`,
        // "é" is 2 bytes in UTF-8 but 1 UTF-16 code unit, so a count of
        // string lengths in place of bytes fails at the boundary.
        value: i === 11 ? `é${"u".repeat(65_486 + extra)}` : "u".repeat(65_536),
      }));
    const total = (list: { name: string; value: string }[]) =>
      4 * (3 + ENV_VALUE_MAX_BYTES) +
      list.reduce(
        (sum, e) =>
          sum + Buffer.byteLength(e.name) + Buffer.byteLength(e.value),
        0,
      );
    expect(total(personal(0))).toBe(ENV_TOTAL_MAX_BYTES);
    for (const { name, value } of personal(0)) {
      expect((await put(alice, `/api/me/secrets/${name}`, value)).status).toBe(
        200,
      );
    }
    const thread = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Large secrets",
    });
    const threadId = thread.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${threadId}/members`, {
      username: "bob",
    });
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Hello",
    });
    await until(async () => host.agent.husks.size === 1);
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const notices = async (user: ActiveUser) =>
      (await user.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .notices as { message: string; kind: string | null; at: string }[];

    // Exactly 1 MiB: every entry goes to the husk, and no notice.
    const atCap = await host.agent.requestEnv(huskId as string);
    expect(atCap.ok && atCap.entries.length).toBe(16);
    expect(await notices(bob)).toEqual([]);

    // One byte more: the save still works, and the husk gets no entries.
    const over = personal(1)[11] as { name: string; value: string };
    expect(total(personal(1))).toBe(ENV_TOTAL_MAX_BYTES + 1);
    expect(
      (await put(alice, `/api/me/secrets/${over.name}`, over.value)).status,
    ).toBe(200);
    expect(await host.agent.requestEnv(huskId as string)).toEqual({
      ok: true,
      entries: [],
      portalUrl: `https://${threadId}-p{port}.husks.example-portals.lan/`,
      threadId,
    });
    const seen = await notices(bob);
    expect(seen).toEqual([
      {
        message: SECRETS_TOO_LARGE_NOTICE,
        kind: SECRETS_TOO_LARGE,
        at: expect.any(String),
      },
    ]);
    expect(await notices(alice)).toEqual(seen);
    // A non-member does not see the thread at all.
    const carol = await activeUser(h, "carol-2");
    expect(
      (await carol.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(404);

    // Nothing in the notice tells another member the size of alice's
    // personal secrets, the total, or her secrets' names.
    const personalBytes = total(personal(1)) - 4 * (3 + ENV_VALUE_MAX_BYTES);
    const text = JSON.stringify(seen);
    for (const leak of [
      String(personalBytes),
      String(Math.round(personalBytes / 1024)),
      String(ENV_TOTAL_MAX_BYTES + 1),
      "personal",
      "U11",
      "alice",
    ]) {
      expect(text).not.toContain(leak);
    }

    // Below the cap again, the husk gets its entries back.
    expect(
      (await alice.client.req("DELETE", "/api/me/secrets/U11")).status,
    ).toBe(204);
    const after = await host.agent.requestEnv(huskId as string);
    expect(after.ok && after.entries.length).toBe(15);
    expect(await notices(bob)).toHaveLength(1);
  });
});
