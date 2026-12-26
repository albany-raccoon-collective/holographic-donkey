import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Job } from "@holographic-donkey/protocol";
import { callTool, type McpCaller, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  readyTemplate,
  startServer,
  until,
} from "./test/harness.ts";

// The MCP tool update_project (#790): it changes a project's husk size with
// the code, rules, and errors of PATCH /api/projects/:id. A size that no
// registered host can hold gets husk-size-too-large at POST, PATCH, and the
// tool (#804).

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";
const BIG = { cpus: 8, memoryMiB: 16_384, diskGiB: 40 };

async function owner(name = "alice"): Promise<ActiveUser> {
  const user = await activeUser(h, name);
  h.github.reach.set(`${name}-gh`, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state");
  await user.client.req(
    "GET",
    `/api/github/callback?code=${name}-gh-x&state=${state}`,
  );
  const saved = await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-not-real",
  });
  expect(saved.status).toBe(200);
  return user;
}

async function project(user: ActiveUser): Promise<string> {
  const reply = await user.client.req("POST", "/api/projects", { repo: REPO });
  expect(reply.status).toBe(201);
  return reply.body.project.id;
}

const caller = (
  userId: string,
  scope: "read" | "send" = "send",
): McpCaller => ({ userId, scope, tokenId: "test-token-id" });

// biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
const tool = async (who: McpCaller, args: unknown): Promise<any> =>
  (
    await callTool(
      mcpTools(h.app.services),
      who,
      "update_project",
      args,
      (e) => {
        throw e;
      },
    )
  ).structuredContent;

const patch = (user: ActiveUser, projectId: string, input: object) =>
  user.client.req("PATCH", `/api/projects/${projectId}`, input);

const sizeOf = async (projectId: string) =>
  (
    await h.db.query<{ husk_size: unknown }>(
      "SELECT husk_size FROM projects WHERE id = $1",
      [projectId],
    )
  )[0]?.husk_size;

const auditRows = async () =>
  (
    await h.db.query<{ actor_user_id: string; details: unknown }>(
      "SELECT actor_user_id, details FROM audit_log WHERE action = 'mcp.project-updated' ORDER BY id",
    )
  ).map((row) => ({ actor: row.actor_user_id, details: row.details }));

describe("update_project (#790)", () => {
  test("the owner changes the husk size; the result is the project of GET, and one audit row", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const got = await tool(caller(alice.id), { projectId, huskSize: BIG });
    const read = await alice.client.req("GET", `/api/projects/${projectId}`);
    expect(read.body.project.huskSize).toEqual(BIG);
    expect(got).toEqual({ project: read.body.project });
    expect(await auditRows()).toEqual([
      {
        actor: alice.id,
        details: { tokenId: "test-token-id", projectId, ...BIG },
      },
    ]);
    // Without huskSize, nothing changes.
    expect(await tool(caller(alice.id), { projectId })).toEqual({
      project: read.body.project,
    });
    expect(await sizeOf(projectId)).toEqual(BIG);
  });

  test("another user and a missing project get not-found, as from PATCH, and nothing changes", async () => {
    const alice = await owner();
    const bob = await owner("bob");
    const projectId = await project(alice);
    const before = await sizeOf(projectId);
    const refused = await patch(bob, projectId, { huskSize: BIG });
    expect(refused.status).toBe(404);
    expect(await tool(caller(bob.id), { projectId, huskSize: BIG })).toEqual(
      refused.body,
    );
    expect(
      await tool(caller(alice.id), { projectId: "no-such", huskSize: BIG }),
    ).toEqual(refused.body);
    expect(await sizeOf(projectId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test("a read token gets forbidden, and nothing changes", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const before = await sizeOf(projectId);
    const got = await tool(caller(alice.id, "read"), {
      projectId,
      huskSize: BIG,
    });
    expect(got.error.code).toBe("forbidden");
    expect(await sizeOf(projectId)).toEqual(before);
  });

  test("a size outside the limits gets invalid-request, as from PATCH; with no host, a very large size is taken by both", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const before = await sizeOf(projectId);
    for (const huskSize of [
      { cpus: 0, memoryMiB: 4096, diskGiB: 20 },
      { cpus: 2, memoryMiB: 255, diskGiB: 20 },
      { cpus: 2, memoryMiB: 4096, diskGiB: 0 },
      { cpus: 2.5, memoryMiB: 4096, diskGiB: 20 },
    ]) {
      const refused = await patch(alice, projectId, { huskSize });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe("invalid-request");
      const got = await tool(caller(alice.id), { projectId, huskSize });
      expect(got.error.code).toBe("invalid-request");
    }
    expect(await sizeOf(projectId)).toEqual(before);
    // No host reported its capacity, so there is no limit to check (#804).
    const huge = { cpus: 512, memoryMiB: 4_194_304, diskGiB: 100_000 };
    expect((await patch(alice, projectId, { huskSize: huge })).status).toBe(
      200,
    );
    expect(
      (await tool(caller(alice.id), { projectId, huskSize: BIG })).project
        .huskSize,
    ).toEqual(BIG);
  });

  test("a field other than huskSize gets invalid-request", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const got = await tool(caller(alice.id), {
      projectId,
      baseBranch: "other",
    });
    expect(got.error.code).toBe("invalid-request");
    const read = await alice.client.req("GET", `/api/projects/${projectId}`);
    expect(read.body.project.baseBranch).toBe("main");
  });

  test("after the change, a new husk copies the ready template with the new size, and nothing rebuilds", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1");
    const runs = () => [...host.agent.runs.keys()];
    // The build that the new project started, if any, ends first.
    await readyTemplate(h, projectId, "host-1", "tpl-ready");
    const buildsBefore = runs().filter((id) => id.startsWith("build:")).length;
    const got = await tool(caller(alice.id), { projectId, huskSize: BIG });
    expect(got.project.huskSize).toEqual(BIG);
    const made = await alice.client.req("POST", "/api/threads", { projectId });
    expect(made.status).toBe(201);
    const threadId = made.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Do the work",
    });
    await until(() => runs().some((id) => id.startsWith("spawn:")));
    const spawnId = runs().find((id) => id.startsWith("spawn:")) as string;
    const text = await h.app.services.kv.get(`hd:job:${spawnId}`);
    const job = JSON.parse(text as string).job as Job;
    expect(job).toMatchObject({
      kind: "spawn",
      template: "tpl-ready",
      size: BIG,
      project: { huskSize: BIG },
    });
    // A size change needs no new template: the host sets the size on the copy.
    expect(runs().filter((id) => id.startsWith("build:"))).toHaveLength(
      buildsBefore,
    );
  });
});

describe("a husk size that no host can hold (#804)", () => {
  // The largest host value of each part comes from a different host.
  const HOSTS = [
    { id: "host-a", cpus: 16, memoryMiB: 32_768, diskGiB: 100 },
    { id: "host-b", cpus: 8, memoryMiB: 65_536, diskGiB: 50 },
  ];
  const LARGEST = { cpus: 16, memoryMiB: 65_536, diskGiB: 100 };

  /** A host row with the totals of its last capacity report, and less free room. */
  async function host(id: string, total: typeof LARGEST | null) {
    const capacity = total && {
      cpus: { total: total.cpus, free: 1 },
      memoryMiB: { total: total.memoryMiB, free: 256 },
      diskGiB: { total: total.diskGiB, free: 1 },
      gpus: [],
    };
    await h.db.query(
      "INSERT INTO hosts (id, token_hash, capacity) VALUES ($1, $2, $3::text::jsonb)",
      [id, `hash-${id}`, capacity && JSON.stringify(capacity)],
    );
  }

  const over = [
    {
      size: { ...BIG, cpus: LARGEST.cpus + 1 },
      message: "huskSize.cpus: 17 is more than the largest host has (16 CPUs).",
    },
    {
      size: { ...BIG, memoryMiB: LARGEST.memoryMiB + 1 },
      message:
        "huskSize.memoryMiB: 65537 is more than the largest host has (65536 MiB of memory).",
    },
    {
      size: { ...BIG, diskGiB: LARGEST.diskGiB + 1 },
      message:
        "huskSize.diskGiB: 101 is more than the largest host has (100 GiB of disk).",
    },
  ];

  test("PATCH and update_project refuse each part over the largest host's total with 409, and take a size at it", async () => {
    for (const { id, ...total } of HOSTS) await host(id, total);
    // A host that never reported its capacity has no limit to give.
    await host("host-new", null);
    const alice = await owner();
    const projectId = await project(alice);
    const before = await sizeOf(projectId);
    for (const { size, message } of over) {
      const refused = await patch(alice, projectId, { huskSize: size });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toEqual({
        code: "husk-size-too-large",
        message,
      });
      const got = await tool(caller(alice.id), {
        projectId,
        huskSize: size,
      });
      expect(got.error).toEqual({ code: "husk-size-too-large", message });
    }
    expect(await sizeOf(projectId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
    // The total counts, not the free room.
    const patched = await patch(alice, projectId, { huskSize: LARGEST });
    expect(patched.status).toBe(200);
    expect(patched.body.project.huskSize).toEqual(LARGEST);
    expect(
      (await tool(caller(alice.id), { projectId, huskSize: BIG })).project
        .huskSize,
    ).toEqual(BIG);
  });

  test("POST /api/projects refuses each part over the largest host's total with 409, and takes a size at it", async () => {
    for (const { id, ...total } of HOSTS) await host(id, total);
    const alice = await owner();
    for (const { size, message } of over) {
      const refused = await alice.client.req("POST", "/api/projects", {
        repo: REPO,
        huskSize: size,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toEqual({
        code: "husk-size-too-large",
        message,
      });
    }
    expect(await h.db.query("SELECT 1 FROM projects")).toEqual([]);
    const made = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      huskSize: LARGEST,
    });
    expect(made.status).toBe(201);
    expect(made.body.project.huskSize).toEqual(LARGEST);
  });

  test("with no host, POST takes a very large size; a smaller host later changes no project, and a change of another field still works", async () => {
    const alice = await owner();
    const huge = { cpus: 512, memoryMiB: 4_194_304, diskGiB: 100_000 };
    const made = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      huskSize: huge,
    });
    expect(made.status).toBe(201);
    const projectId = made.body.project.id as string;
    await host("host-small", { cpus: 2, memoryMiB: 4096, diskGiB: 20 });
    expect(await sizeOf(projectId)).toEqual(huge);
    // Only a size in the request is checked.
    const renamed = await patch(alice, projectId, { baseBranch: "other" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.project.huskSize).toEqual(huge);
    expect(
      (await patch(alice, projectId, { huskSize: huge })).body.error.code,
    ).toBe("husk-size-too-large");
  });

  test("a connected host's capacity report sets the limit", async () => {
    await connectHost(h, "host-1");
    await until(
      async () =>
        (
          await h.db.query(
            "SELECT 1 FROM hosts WHERE id = 'host-1' AND capacity IS NOT NULL",
          )
        ).length === 1,
    );
    const alice = await owner();
    const projectId = await project(alice);
    // The fake host has 16 CPUs.
    const got = await tool(caller(alice.id), {
      projectId,
      huskSize: { ...BIG, cpus: 17 },
    });
    expect(got.error.code).toBe("husk-size-too-large");
    expect(
      (
        await tool(caller(alice.id), {
          projectId,
          huskSize: { ...BIG, cpus: 16 },
        })
      ).project.huskSize,
    ).toEqual({ ...BIG, cpus: 16 });
  });
});
