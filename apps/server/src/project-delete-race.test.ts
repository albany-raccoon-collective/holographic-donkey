import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Db } from "./db.ts";
import {
  type ActiveUser,
  activeUser,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// A project delete races a thread create or an undelete (#735). The delete
// locks the project row FOR UPDATE before it checks for live threads. The
// create, the start, and the undelete lock it FOR SHARE. So one side waits
// for the other's commit, and they cannot both commit.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

/** alice owns a project with one deleted thread. */
async function fixture() {
  const alice = await activeUser(h, "alice");
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const projectId = project.body.project.id as string;
  const created = await alice.client.req("POST", "/api/threads", {
    projectId,
    title: "Old work",
  });
  expect(created.status).toBe(201);
  const threadId = created.body.thread.id as string;
  expect(
    (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
  ).toBe(204);
  return { alice, projectId, threadId };
}

/**
 * A transaction that runs `body`, then stays open until `commit()`. `held`
 * resolves when `body` is done.
 */
function hold(body: (tx: Db) => Promise<void>) {
  let commit = () => {};
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let holding = () => {};
  const held = new Promise<void>((resolve) => {
    holding = resolve;
  });
  const done = h.db.transaction(async (tx) => {
    await body(tx);
    holding();
    await committed;
  });
  return { held, commit, done };
}

/** Waits until a statement of this test's schema waits on a lock. */
async function waitsOnLock(query: string) {
  await until(
    async () =>
      (
        await h.db.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE application_name = current_setting('application_name')
             AND wait_event_type = 'Lock'
             AND query = $1`,
          [query],
        )
      ).length === 1,
  );
}

const liveThreads = async (projectId: string) =>
  await h.db.query(
    "SELECT id FROM threads WHERE project_id = $1 AND deleted_at IS NULL",
    [projectId],
  );

const projectDeleted = async (projectId: string) =>
  (
    await h.db.query("SELECT deleted_at FROM projects WHERE id = $1", [
      projectId,
    ])
  )[0]?.deleted_at !== null;

const SHARE = "SELECT deleted_at FROM projects WHERE id = $1 FOR SHARE";
const UPDATE =
  "SELECT 1 FROM projects WHERE id = $1 AND deleted_at IS NULL FOR UPDATE";

/** A project delete that holds the row lock, not yet committed. */
const deleting = (projectId: string) =>
  hold(async (tx) => {
    await tx.query(UPDATE, [projectId]);
    await tx.query("UPDATE projects SET deleted_at = now() WHERE id = $1", [
      projectId,
    ]);
  });

const deleteProject = (alice: ActiveUser, projectId: string) =>
  alice.client.req("DELETE", `/api/projects/${projectId}`);

// PGlite has one connection, so no second transaction can hold the project
// row while the other side waits. The server-postgres check runs these.
describe.skipIf(!process.env.HD_TEST_DATABASE_URL)(
  "project delete races, on Postgres",
  () => {
    test("a thread create that waits for a project delete gets not-found", async () => {
      const { alice, projectId } = await fixture();
      const del = deleting(projectId);
      await del.held;
      const create = alice.client.req("POST", "/api/threads", {
        projectId,
        title: "Late",
      });
      await waitsOnLock(SHARE);
      del.commit();
      await del.done;
      const reply = await create;
      expect([reply.status, reply.body.error?.code]).toEqual([
        404,
        "not-found",
      ]);
      expect(await liveThreads(projectId)).toEqual([]);
    });

    test("a thread start that waits for a project delete gets not-found", async () => {
      const { alice, projectId } = await fixture();
      const del = deleting(projectId);
      await del.held;
      const start = h.app.services.turns.start(
        projectId,
        alice.id,
        "Late",
        crypto.randomUUID(),
        "Do the work",
        null,
        null,
      );
      const outcome = start.then(
        () => "started",
        (error) => error,
      );
      await waitsOnLock(SHARE);
      del.commit();
      await del.done;
      expect(await outcome).toMatchObject({ code: "not-found" });
      expect(await liveThreads(projectId)).toEqual([]);
    });

    test("an undelete that waits for a project delete gets thread-deleted", async () => {
      const { alice, projectId, threadId } = await fixture();
      const del = deleting(projectId);
      await del.held;
      const undelete = alice.client.req(
        "POST",
        `/api/threads/${threadId}/undelete`,
        {},
      );
      await waitsOnLock(SHARE);
      del.commit();
      await del.done;
      const reply = await undelete;
      expect([
        reply.status,
        reply.body.error?.code,
        reply.body.error?.message,
      ]).toEqual([409, "thread-deleted", "The project is deleted."]);
      expect(await liveThreads(projectId)).toEqual([]);
    });

    test("a project delete that waits for a thread create gets project-has-threads", async () => {
      const { alice, projectId } = await fixture();
      // A create that holds the project row FOR SHARE, as createThread does,
      // with its thread not yet committed.
      const create = hold(async (tx) => {
        await tx.query(SHARE, [projectId]);
        await tx.query(
          `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at)
           VALUES ($1, $2, $3, 'Late', now(), now())`,
          [crypto.randomUUID(), projectId, alice.id],
        );
      });
      await create.held;
      const del = deleteProject(alice, projectId);
      await waitsOnLock(UPDATE);
      create.commit();
      await create.done;
      const reply = await del;
      expect([reply.status, reply.body.error?.code]).toEqual([
        409,
        "project-has-threads",
      ]);
      expect(await projectDeleted(projectId)).toBe(false);
      expect(await liveThreads(projectId)).toHaveLength(1);
    });

    test("a project delete that waits for an undelete gets project-has-threads", async () => {
      const { alice, projectId, threadId } = await fixture();
      // An undelete that holds the thread row and the project row, in that
      // order, as undeleteNow does, not yet committed.
      const undelete = hold(async (tx) => {
        await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR UPDATE", [
          threadId,
        ]);
        await tx.query(SHARE, [projectId]);
        await tx.query("UPDATE threads SET deleted_at = NULL WHERE id = $1", [
          threadId,
        ]);
      });
      await undelete.held;
      const del = deleteProject(alice, projectId);
      await waitsOnLock(UPDATE);
      undelete.commit();
      await undelete.done;
      const reply = await del;
      expect([reply.status, reply.body.error?.code]).toEqual([
        409,
        "project-has-threads",
      ]);
      expect(await projectDeleted(projectId)).toBe(false);
      expect(await liveThreads(projectId)).toEqual([{ id: threadId }]);
    });
  },
);
