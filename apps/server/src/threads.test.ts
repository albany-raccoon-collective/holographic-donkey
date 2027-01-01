import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  AgentEventSchema,
  type ClaudeCodeEvent,
  encodeLine,
  type FakeAgentRunner,
  type FakeAgentRunnerOptions,
  FakeHostAgent,
  HUSK_DELETED_REASON,
  type HuskSize,
  LineDecoder,
  type StreamChannel,
  StreamFrameSchema,
  type Thread,
  ThreadSchema,
  TurnSchema,
} from "@holographic-donkey/protocol";
import { repoPermissions } from "./github.ts";
import { githubConnections } from "./routes/github.ts";
import {
  type ActiveUser,
  activeUser,
  Client,
  connectHost,
  type Harness,
  hostSocket,
  PASSWORD,
  readyTemplate,
  startServer,
  until,
  untilRunnerHas,
  WEB_ORIGIN,
} from "./test/harness.ts";
import {
  HOST_TIMEOUT_REASON,
  OLD_RUNNER_EFFORT_KIND,
  OLD_RUNNER_EFFORT_NOTICE,
  RESTORE_MESSAGE_MAX,
  RUNNER_NO_START_REASON,
  TURN_TOKEN_TTL_MS,
  Turns,
  type TurnsDeps,
} from "./turns.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

/**
 * The turn's gh token in its sealed `turn_tokens` row, or null. The runner
 * never gets it in `turn.start` (#1003), so the tests read it here. The
 * turn's end wipes it, so read it before.
 */
async function turnGhToken(turnId: string): Promise<string | null> {
  const [row] = await h.db.query(
    "SELECT gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
    [turnId],
  );
  return row?.gh_token_sealed
    ? h.box.open(row.gh_token_sealed as string, `gh:${turnId}`)
    : null;
}

async function connectGithub(user: ActiveUser, login: string) {
  h.github.reach.set(login, [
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
  const back = await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  expect(back.status).toBe(303);
  expect(back.headers.get("location")).toBe("/settings/github?connected=1");
  return state;
}

async function saveCredential(user: ActiveUser, value: string) {
  const reply = await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value,
  });
  expect(reply.status).toBe(200);
}

/** alice owns a project and a thread shared with bob; both saved a credential. */
async function sharedThread(githubIdentity: "creator" | "bot" = "creator") {
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  await connectGithub(alice, "alice-gh");
  await saveCredential(alice, "sk-ant-api03-alicesecret0001");
  await saveCredential(bob, "sk-ant-api03-bobsecret00002");
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity,
  });
  expect(project.status).toBe(201);
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Fix the build",
  });
  expect(thread.status).toBe(201);
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${thread.body.thread.id}/members`,
    { username: "bob" },
  );
  expect(shared.status).toBe(201);
  return {
    alice,
    bob,
    projectId: project.body.project.id as string,
    threadId: thread.body.thread.id as string,
  };
}

/** The scoped user tokens made for git, without each turn's gh token. */
const gitScoped = () => h.github.scoped.filter((s) => s.permission !== "gh");

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

describe("turns", () => {
  test("two users' turns on one thread carry each sender's token, and a token dies with its turn", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const firstTurnId = crypto.randomUUID();
    const secondTurnId = crypto.randomUUID();
    const sent = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: firstTurnId,
        text: "First, from alice",
      },
    );
    expect(sent.status).toBe(202);
    const queuedByBob = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: secondTurnId,
        text: "Second, from bob",
      },
    );
    expect(queuedByBob.body.turn.status).toBe("queued");

    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [husk] = [...host.agent.husks.keys()];
    expect(host.agent.husks.get(husk as string)).toBe("running");

    const store = h.app.modelProxyStore;
    const first = await host.agent.requestTurnToken(husk as string);
    if (!first.ok || first.kind !== "turn") throw new Error("no token");
    const firstClaims = await store.findTurnToken(first.token);
    expect(firstClaims?.claims.senderUserId).toBe(alice.id);
    expect(firstClaims?.claims.threadId).toBe(threadId);
    expect(firstClaims?.revoked).toBe(false);
    // Only a hash is stored while the turn runs, plus the sealed token.
    expect(
      JSON.stringify(await h.db.query("SELECT * FROM turn_tokens")),
    ).not.toContain(first.token);

    // A turn is running in the database before turn.start reaches the
    // runner, so wait for the runner before it finishes the turn.
    const runner = host.runnerFor(husk as string);
    await until(() => runner.running.has(firstTurnId));
    runner.finishTurns();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    expect((await store.findTurnToken(first.token))?.revoked).toBe(true);

    const second = await host.agent.requestTurnToken(husk as string);
    if (!second.ok || second.kind !== "turn") throw new Error("no token");
    expect(second.token).not.toBe(first.token);
    expect((await store.findTurnToken(second.token))?.claims.senderUserId).toBe(
      bob.id,
    );

    await until(() => runner.running.has(secondTurnId));
    runner.finishTurns();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "completed",
    );
    expect((await store.findTurnToken(second.token))?.revoked).toBe(true);
    const none = await host.agent.requestTurnToken(husk as string);
    expect(none).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    // Both turns ran in one husk, spawned once.
    expect(host.agent.husks.size).toBe(1);
  });

  test("a thread view that fails to publish after a turn change is logged, not left unhandled", async () => {
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1");
    // Only threadView reads thread_notices; make that read fail.
    const query = h.db.query;
    h.db.query = (async (text: string, params?: unknown[]) => {
      if (text.includes("FROM thread_notices")) throw new Error("db gone");
      return query(text, params);
    }) as typeof query;
    const sent = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Hello" },
    );
    expect(sent.status).toBe(202);
    await until(() =>
      h.lines.some((line) => line.includes("thread publish failed")),
    );
    h.db.query = query;
  });

  test("a message sent twice with the same turn ID starts one turn", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1");
    const turnId = crypto.randomUUID();
    const replies = await Promise.all(
      [1, 2, 3].map(() =>
        alice.client.req("POST", `/api/threads/${threadId}/messages`, {
          turnId,
          text: "Only once",
        }),
      ),
    );
    for (const reply of replies) {
      expect(reply.status).toBe(202);
      expect(reply.body.turn.id).toBe(turnId);
    }
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const after = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId,
        text: "Only once",
      },
    );
    expect(after.body.turn.status).toBe("completed");
    expect(await turns(alice, threadId)).toHaveLength(1);
    const runner = [...host.runners.values()][0];
    expect(runner?.starts.get(turnId)).toBe(1);
    // Another user cannot reuse the turn ID.
    const stolen = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId,
        text: "Mine now",
      },
    );
    expect(stolen.status).toBe(409);
  });

  test("every agent event reaches the browser stream and the event log, with one turn.ended", async () => {
    const event: ClaudeCodeEvent = {
      type: "system",
      subtype: "init",
      session_id: "session-abc",
      model: "claude",
    };
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { events: () => [event] } });
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const received: { type: string; seq?: number; event?: unknown }[] = [];
    ws.onmessage = (m) => received.push(JSON.parse(String(m.data)));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Go",
    });
    await until(() =>
      received.some(
        (m) =>
          m.type === "agent-event" &&
          (m.event as { type: string }).type === "turn.ended",
      ),
    );
    const agentEvents = received.filter((m) => m.type === "agent-event");
    expect(agentEvents.map((m) => (m.event as { type: string }).type)).toEqual([
      "turn.started",
      "turn.event",
      "turn.ended",
    ]);
    for (const m of agentEvents) AgentEventSchema.parse(m.event);
    ws.close();
    const log = await alice.client.req(
      "GET",
      `/api/threads/${threadId}/events?afterSeq=0`,
    );
    expect(log.body.events.map((e: { seq: number }) => e.seq)).toEqual(
      agentEvents.map((m) => m.seq),
    );
    // The next turn resumes the Claude Code session.
    const rows = await h.db.query(
      "SELECT claude_session_id FROM threads WHERE id = $1",
      [threadId],
    );
    expect(rows[0]?.claude_session_id).toBe("session-abc");
  });

  test("secret values in turn events are masked in the stored rows, the stream frames, and the turn (#91)", async () => {
    // Test values only.
    const projectValue = "probe-project-value-not-real";
    const personalValue =
      "probe 'personal' line-one not-real\r\n  \"probe\\line-two\" not-real";
    const [lineOne, indented] = personalValue.split("\r\n") as [string, string];
    // A line is found without its end spaces too.
    const lineTwo = indented.trim();
    const numberValue = "8675309123";
    const shortValue = "pr0be!";
    const { alice, projectId, threadId } = await sharedThread();
    const values = [
      [`/api/projects/${projectId}/secrets/PROJECT_TOKEN`, projectValue],
      [`/api/projects/${projectId}/secrets/PROJECT_NUMBER`, numberValue],
      ["/api/me/secrets/SSH_KEY", personalValue],
      ["/api/me/secrets/SHORT", shortValue],
    ] as const;
    for (const [path, value] of values) {
      expect((await alice.client.req("PUT", path, { value })).status).toBe(200);
    }
    const envOutput = `PROJECT_TOKEN=${projectValue}\nSSH_KEY="${personalValue}"\nSHORT=${shortValue}\n`;
    const events: ClaudeCodeEvent[] = [
      // A tool prints the secrets, as `cat ~/.env` does.
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: envOutput },
          ],
        },
        parent_tool_use_id: null,
      },
      // A JSON value in a string in a string, a line printed alone, an
      // object key, and a number.
      {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude",
          content: [
            {
              type: "tool_use",
              id: "toolu_2",
              name: "Bash",
              input: {
                command: JSON.stringify(
                  JSON.stringify({ key: personalValue, token: projectValue }),
                ),
                [projectValue]: `${lineOne} then ${lineTwo}`,
                count: Number(numberValue),
              },
            },
          ],
        },
        parent_tool_use_id: null,
      },
    ];
    let channel: StreamChannel | undefined;
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false, events: () => events },
      host: {
        onStream: (open, opened) => {
          if (open.kind !== "agent-events") return opened.close("no");
          channel = opened;
          host.runnerFor(open.huskId).attach(opened);
        },
      },
    });
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const frames: string[] = [];
    ws.onmessage = (m) => frames.push(String(m.data));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Print the env",
    });
    await until(() => frames.filter((f) => f.includes("toolu_")).length === 2);
    // The runner fails the turn with a reason that holds a value.
    channel?.write(
      encodeLine({
        type: "turn.ended",
        turnId,
        outcome: { status: "failed", reason: `exit 1: ${projectValue}` },
      }),
    );
    await until(() => frames.some((f) => f.includes('"turn.ended"')));
    ws.close();

    const rows = await h.db.query<{ event: unknown }>(
      "SELECT event FROM turn_events WHERE thread_id = $1 ORDER BY seq",
      [threadId],
    );
    const stored = rows.map((row) => JSON.stringify(row.event));
    const [turn] = await turns(alice, threadId);
    for (const text of [...stored, ...frames, JSON.stringify(turn)]) {
      for (const value of [projectValue, numberValue, lineOne, lineTwo]) {
        expect(text).not.toContain(value);
        // Also escaped, as in a JSON value in a string.
        expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
      }
    }
    expect(turn.reason).toBe("exit 1: [secret]");
    // The rows hold the events shape (#1084).
    const transcript = (seq: number) =>
      (
        (rows[seq] as { event: unknown }).event as {
          events: Record<string, unknown>[];
        }
      ).events[0];
    expect(transcript(1)).toEqual({
      kind: "tool.result",
      parentCallId: null,
      callId: "toolu_1",
      // The short value is not masked.
      output: `PROJECT_TOKEN=[secret]\nSSH_KEY="[secret]"\nSHORT=${shortValue}\n`,
      isError: false,
    });
    expect((transcript(2) as { input: unknown }).input).toEqual({
      command: JSON.stringify(
        JSON.stringify({ key: "[secret]", token: "[secret]" }),
      ),
      "[secret]": "[secret] then [secret]",
      count: "[secret]",
    });
    // The frames carry the same masked events as the rows.
    const agentFrames = frames
      .map((f) => JSON.parse(f))
      .filter((m) => m.type === "agent-event");
    expect(agentFrames.map((m) => m.event)).toEqual(
      rows.map((row) => row.event),
    );
  });

  test("failQueued and husk.state mask secrets in turns.reason and husks.reason (#299)", async () => {
    const projectValue = "probe-host-err-project-not-real";
    const personalValue =
      "probe-host-err-line1-not-real\nprobe-host-err-line2-not-real";
    const [lineOne, lineTwo] = personalValue.split("\n") as [string, string];
    const { alice, projectId, threadId } = await sharedThread();
    expect(
      (
        await alice.client.req(
          "PUT",
          `/api/projects/${projectId}/secrets/PROJECT_TOKEN`,
          { value: projectValue },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await alice.client.req("PUT", "/api/me/secrets/PERSONAL_KEY", {
          value: personalValue,
        })
      ).status,
    ).toBe(200);

    let mode: "ok" | "fail-wake" | "fail-spawn" = "ok";
    const host = await connectHost(h, "host-1", {
      host: {
        fail: (job) => {
          if (mode === "fail-wake" && job.kind === "wake") {
            return { code: "internal", message: `wake leaked ${lineTwo}` };
          }
          if (mode === "fail-spawn" && job.kind === "spawn") {
            return {
              code: "internal",
              message: `spawn leaked ${projectValue}`,
            };
          }
          return undefined;
        },
      },
    });
    await readyTemplate(h, projectId, "host-1");

    // Start a husk cleanly so we can test wake failure and husk.state failure.
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "First turn",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const [firstHusk] = await h.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE thread_id = $1",
      [threadId],
    );
    const firstHuskId = firstHusk?.id as string;

    // Wake failure goes straight into failQueued -> turns.reason.
    await h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId: firstHuskId,
      state: "paused",
      at: new Date(h.clock.t).toISOString(),
    });
    host.agent.husks.set(firstHuskId, "paused");
    mode = "fail-wake";
    const wakeTurnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: wakeTurnId,
      text: "Wake turn",
    });
    await until(
      async () =>
        (await turns(alice, threadId)).find(
          (t: { id: string }) => t.id === wakeTurnId,
        )?.status === "failed",
    );
    const [wakeRow] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM turns WHERE id = $1",
      [wakeTurnId],
    );
    expect(wakeRow?.reason).toBe("The husk did not wake: wake leaked [secret]");
    expect(wakeRow?.reason).not.toContain(lineTwo);
    // The stored turn.ended has the same masked reason.
    expect(
      (
        await h.db.query<{ event: unknown }>(
          "SELECT event FROM turn_events WHERE turn_id = $1 AND event->>'type' = 'turn.ended'",
          [wakeTurnId],
        )
      ).map((r) => r.event),
    ).toEqual([
      {
        type: "turn.ended",
        turnId: wakeTurnId,
        outcome: {
          status: "failed",
          reason: "The husk did not wake: wake leaked [secret]",
        },
      },
    ]);

    // A husk.state failure report masks husks.reason in Postgres.
    await h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId: firstHuskId,
      state: "failed",
      reason: `vm crashed: ${lineOne}`,
      at: new Date(h.clock.t).toISOString(),
    });
    const [stateRow] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM husks WHERE id = $1",
      [firstHuskId],
    );
    expect(stateRow?.reason).toBe("vm crashed: [secret]");
    expect(stateRow?.reason).not.toContain(lineOne);

    // Spawn failure masks husks.reason and turns.reason.
    mode = "fail-spawn";
    const spawnTurnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: spawnTurnId,
      text: "Spawn turn",
    });
    await until(
      async () =>
        (await turns(alice, threadId)).find(
          (t: { id: string }) => t.id === spawnTurnId,
        )?.status === "failed",
    );
    const [spawnTurn] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM turns WHERE id = $1",
      [spawnTurnId],
    );
    expect(spawnTurn?.reason).toBe(
      "The husk did not start: spawn leaked [secret]",
    );
    const [spawnHusk] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM husks WHERE thread_id = $1 AND id <> $2",
      [threadId, firstHuskId],
    );
    expect(spawnHusk?.reason).toBe("spawn leaked [secret]");
  });

  test("restore-failed masks secrets in threads.restore_failed_message before slicing (#299)", async () => {
    const projectValue = "probe-restore-project-not-real";
    const { alice, projectId, threadId } = await sharedThread();
    expect(
      (
        await alice.client.req(
          "PUT",
          `/api/projects/${projectId}/secrets/PROJECT_TOKEN`,
          { value: projectValue },
        )
      ).status,
    ).toBe(200);
    await connectHost(h, "host-1", {
      host: {
        fail: (job) =>
          job.kind === "spawn"
            ? {
                code: "restore-failed",
                // Secret straddles RESTORE_MESSAGE_MAX so slicing first would leak its start.
                message: `${"x".repeat(RESTORE_MESSAGE_MAX - 8)}${projectValue}`,
              }
            : undefined,
      },
    });
    await readyTemplate(h, projectId, "host-1");

    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Restore turn",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    const [threadRow] = await h.db.query<{ restore_failed_message: string }>(
      "SELECT restore_failed_message FROM threads WHERE id = $1",
      [threadId],
    );
    expect(threadRow?.restore_failed_message).toBe(
      `${"x".repeat(RESTORE_MESSAGE_MAX - 8)}[secret]`,
    );
    expect(threadRow?.restore_failed_message).not.toContain(
      projectValue.slice(0, 8),
    );
    const threadView = await alice.client.req(
      "GET",
      `/api/threads/${threadId}`,
    );
    expect(threadView.body.thread.restoreFailed?.message).toBe(
      `${"x".repeat(RESTORE_MESSAGE_MAX - 8)}[secret]`,
    );
    const [turnRow] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM turns WHERE id = $1",
      [turnId],
    );
    expect(turnRow?.reason).toContain("[secret]");
    expect(turnRow?.reason).not.toContain(projectValue.slice(0, 8));
  });

  test("cancel stops a running turn; a deleted husk fails its turn", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Long",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    const again = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    expect(again.body.error.code).toBe("turn-ended");

    const next = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: next,
      text: "Again",
    });
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()];
    await h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId: huskId as string,
      state: "deleted",
      at: new Date().toISOString(),
    });
    const ended = (await turns(alice, threadId))[1];
    expect(ended.status).toBe("failed");
    expect(ended.reason).toBe(HUSK_DELETED_REASON);
  });

  test("send now cancels the running turn and starts the chosen turn before older queued turns", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const third = crypto.randomUUID();
    // Bob's cap is 1, and his running turn holds it. The press cancels that
    // turn, so his slot comes free for his chosen turn.
    await h.db.query(
      "UPDATE users SET max_concurrent_turns = 1 WHERE id = $1",
      [bob.id],
    );
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: first,
      text: "Long",
    });
    await until(async () => host.runners.size === 1);
    const runner = [...host.runners.values()][0] as FakeAgentRunner;
    await until(async () => runner.running.has(first));
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: second,
      text: "Queued first",
    });
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: third,
      text: "Queued second",
      model: "haiku",
      effort: "low",
    });

    // Any member can press it, also on another member's turn.
    const pressed = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${third}/send-now`,
      { runningTurnId: first },
    );
    expect(pressed.status).toBe(202);
    expect(pressed.body.turn.id).toBe(third);
    await until(async () => runner.running.has(third));
    const byId = async () =>
      new Map<string, { status: string }>(
        (await turns(alice, threadId)).map((t: { id: string }) => [t.id, t]),
      );
    let now = await byId();
    expect(now.get(first)?.status).toBe("cancelled");
    expect(now.get(second)?.status).toBe("queued");
    expect(now.get(third)?.status).toBe("running");
    // The turn keeps its model and effort.
    expect(runner.models.get(third)).toBe("haiku");
    expect(runner.efforts.get(third)).toBe("low");

    // A press after the turn started changes nothing and gives no error.
    const late = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${third}/send-now`,
      { runningTurnId: first },
    );
    expect(late.status).toBe(202);
    expect(late.body.turn.status).toBe("running");
    expect(runner.running.has(third)).toBe(true);

    // The other queued turn runs after it.
    runner.finishTurns();
    await until(async () => runner.running.has(second));
    now = await byId();
    expect(now.get(third)?.status).toBe("completed");
    runner.finishTurns();
    await until(async () => (await byId()).get(second)?.status === "completed");
    const ended = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${second}/send-now`,
      { runningTurnId: null },
    );
    expect(ended.body.error.code).toBe("turn-ended");
  });

  test("send now with no running turn starts the turn, and a turn ID of another thread gives 404", async () => {
    const { alice, bob, projectId, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { autoComplete: false } });
    await h.db.query(
      "UPDATE users SET max_concurrent_turns = 1 WHERE id = $1",
      [bob.id],
    );
    // Bob's one slot goes to a turn on another thread that he shares.
    const other = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Other",
    });
    const otherId = other.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${otherId}/members`, {
      username: "bob",
    });
    const bobsRunning = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${otherId}/messages`, {
      turnId: bobsRunning,
      text: "Long",
    });
    await until(
      async () => (await turns(bob, otherId))[0]?.status === "running",
    );
    // On this thread, Bob's turn is first and waits on cap, so no turn runs.
    const waits = crypto.randomUUID();
    const chosen = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: waits,
      text: "Waits on cap",
    });
    await until(async () => (await turns(bob, threadId))[0]?.waiting === "cap");
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: chosen,
      text: "Now",
    });
    await h.app.services.turns.idle();

    // The other thread's path with this thread's turn ID changes neither thread.
    const wrong = await bob.client.req(
      "POST",
      `/api/threads/${otherId}/turns/${chosen}/send-now`,
      { runningTurnId: bobsRunning },
    );
    expect(wrong.status).toBe(404);
    await h.app.services.turns.idle();
    expect(
      await h.db.query(
        "SELECT 1 FROM turns WHERE sent_now_at IS NOT NULL AND status = 'queued'",
      ),
    ).toEqual([]);
    expect((await turns(bob, otherId))[0]?.status).toBe("running");
    expect((await turns(alice, threadId))[1]?.status).toBe("queued");

    const pressed = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${chosen}/send-now`,
      { runningTurnId: null },
    );
    expect(pressed.status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    expect((await turns(alice, threadId))[0]?.waiting).toBe("cap");
    expect((await turns(bob, otherId))[0]?.status).toBe("running");
  });

  test("send now cancels only the running turn that the member saw", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const seen = crypto.randomUUID();
    const running = crypto.randomUUID();
    const queued = crypto.randomUUID();
    const chosen = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: seen,
      text: "Seen",
    });
    await until(async () => host.runners.size === 1);
    const runner = [...host.runners.values()][0] as FakeAgentRunner;
    await until(async () => runner.running.has(seen));
    for (const [turnId, text] of [
      [running, "Starts after the seen turn"],
      [queued, "Queued first"],
      [chosen, "Now"],
    ]) {
      await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
        turnId,
        text,
      });
    }
    // The turn that the page showed ends, and the next turn starts.
    runner.finishTurns();
    await until(async () => runner.running.has(running));
    const pressed = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${chosen}/send-now`,
      { runningTurnId: seen },
    );
    expect(pressed.status).toBe(202);
    await h.app.services.turns.idle();
    const status = async () =>
      new Map<string, string>(
        (await turns(alice, threadId)).map(
          (t: { id: string; status: string }) => [t.id, t.status],
        ),
      );
    expect((await status()).get(running)).toBe("running");
    expect(runner.running.has(running)).toBe(true);
    // The chosen turn still goes first.
    runner.finishTurns();
    await until(async () => runner.running.has(chosen));
    expect((await status()).get(running)).toBe("completed");
    expect((await status()).get(queued)).toBe("queued");
  });

  test("send now counts a turn that starts only once against its sender's cap", async () => {
    const { alice, threadId } = await sharedThread();
    // GitHub holds the gh token of the first turn, so that turn is committed
    // as running and still starts. With a cap of 2, Alice has one free slot.
    let release = () => {};
    h.github.hold = new Promise((resolve) => {
      release = resolve;
    });
    await connectHost(h, "host-1", { runner: { autoComplete: false } });
    const starting = crypto.randomUUID();
    const chosen = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: starting,
      text: "Starts",
    });
    await until(async () => h.github.holding === 1);
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: chosen,
      text: "Now",
    });
    const pressed = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${chosen}/send-now`,
      { runningTurnId: null },
    );
    release();
    expect(pressed.status).toBe(202);
    await h.app.services.turns.idle();
    expect(
      (await turns(alice, threadId)).map((t: { status: string }) => t.status),
    ).toEqual(["running", "queued"]);
  });

  test("send now for a sender at the cap gives 409 and cancels nothing", async () => {
    const { alice, bob, projectId, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { autoComplete: false } });
    await h.db.query(
      "UPDATE users SET max_concurrent_turns = 1 WHERE id = $1",
      [bob.id],
    );
    // Bob's one slot goes to a turn on another thread.
    const other = await alice.client.req("POST", "/api/threads", {
      projectId,
      title: "Other",
    });
    const otherId = other.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${otherId}/members`, {
      username: "bob",
    });
    await bob.client.req("POST", `/api/threads/${otherId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Long",
    });
    await until(
      async () => (await turns(bob, otherId))[0]?.status === "running",
    );
    const running = crypto.randomUUID();
    const chosen = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: running,
      text: "Alice's turn",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: chosen,
      text: "Bob's turn",
    });
    const pressed = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${chosen}/send-now`,
      { runningTurnId: running },
    );
    expect(pressed.status).toBe(409);
    expect(pressed.body.error.code).toBe("sender-at-cap");
    await h.app.services.turns.idle();
    const now = await turns(alice, threadId);
    expect(now.map((t: { status: string }) => t.status)).toEqual([
      "running",
      "queued",
    ]);
    expect(
      await h.db.query("SELECT 1 FROM turns WHERE sent_now_at IS NOT NULL"),
    ).toEqual([]);
  });

  test("a turn fails when its sender's credential is rejected", async () => {
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { autoComplete: false } });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Hi",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await h.app.services.turns.failForCredential(
      turnId,
      "Your Anthropic credential was rejected.",
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(
      "Your Anthropic credential was rejected.",
    );
  });

  test("a message needs the sender's Anthropic credential", async () => {
    const { bob, threadId } = await sharedThread();
    await bob.client.req("DELETE", "/api/me/anthropic-credential");
    const reply = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: crypto.randomUUID(),
        text: "Hi",
      },
    );
    expect(reply.body.error.code).toBe("anthropic-credential-missing");
  });
});

describe("models", () => {
  const send = (
    user: ActiveUser,
    threadId: string,
    extra: Record<string, unknown> = {},
  ) =>
    user.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
      ...extra,
    });
  const setDefault = async (user: ActiveUser, defaultModel: unknown) =>
    user.client.req("PUT", "/api/me/default-model", { defaultModel });

  test("turn.start has the message's model, else the sender's default; null overrides a default", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1");
    expect((await setDefault(alice, "sonnet")).body).toEqual({
      defaultModel: "sonnet",
    });
    expect((await setDefault(bob, "haiku")).status).toBe(200);
    const sent = [
      await send(alice, threadId, { model: "opus" }),
      await send(alice, threadId),
      await send(bob, threadId),
      await send(alice, threadId, { model: null }),
    ];
    for (const reply of sent) expect(reply.status).toBe(202);
    const ids = sent.map((reply) => reply.body.turn.id as string);
    await until(async () =>
      (await turns(alice, threadId)).every(
        (turn: { status: string }) => turn.status === "completed",
      ),
    );
    const runner = [...host.runners.values()][0];
    expect(ids.map((id) => runner?.models.get(id))).toEqual([
      "opus",
      "sonnet",
      "haiku",
      null,
    ]);
    expect(
      (await turns(bob, threadId)).map(
        (turn: { model: unknown }) => turn.model,
      ),
    ).toEqual(["opus", "sonnet", "haiku", null]);
  });

  test("a turn takes the sender's default when it is sent, not when it starts", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await setDefault(alice, "sonnet");
    const blocker = await send(alice, threadId, { model: "opus" });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const queued = await send(alice, threadId);
    expect(queued.body.turn).toMatchObject({
      status: "queued",
      model: "sonnet",
    });
    await setDefault(alice, "haiku");
    const [huskId] = [...host.agent.husks.keys()] as string[];
    // The pump commits 'running' before it writes turn.start, so wait on
    // the runner, not on the API status.
    const runner = host.runnerFor(huskId as string);
    await until(async () => runner.running.has(blocker.body.turn.id));
    runner.finishTurns();
    await until(async () => runner.models.has(queued.body.turn.id));
    expect(runner.models.get(blocker.body.turn.id)).toBe("opus");
    expect(runner.models.get(queued.body.turn.id)).toBe("sonnet");
    expect((await turns(alice, threadId))[1].model).toBe("sonnet");
  });

  test("a retry with the same turn ID keeps the turn's first model", async () => {
    const { alice, threadId } = await sharedThread();
    const turnId = crypto.randomUUID();
    const first = await send(alice, threadId, { turnId, model: "opus" });
    const retry = await send(alice, threadId, { turnId, model: "haiku" });
    expect(first.status).toBe(202);
    expect(retry.status).toBe(202);
    expect(retry.body.turn).toMatchObject({ id: turnId, model: "opus" });
    expect(
      (await turns(alice, threadId)).map(
        (turn: { model: unknown }) => turn.model,
      ),
    ).toEqual(["opus"]);
  });

  test("an unknown model gets 400 and starts no turn", async () => {
    const { alice, threadId } = await sharedThread();
    for (const model of ["gpt-5", "Opus", "claude-opus-4-1", ""]) {
      const reply = await send(alice, threadId, { model });
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe("invalid-request");
      expect((await setDefault(alice, model)).status).toBe(400);
    }
    expect((await setDefault(alice, undefined)).status).toBe(400);
    expect(await turns(alice, threadId)).toHaveLength(0);
    const mine = await alice.client.req("GET", "/api/me/default-model");
    expect(mine.body).toEqual({
      defaultModel: null,
      observedDefaultModel: null,
    });
  });

  test("the default persists, and each user reads and changes only their own", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    expect(
      (await alice.client.req("GET", "/api/me/default-model")).body,
    ).toEqual({ defaultModel: null, observedDefaultModel: null });
    await setDefault(alice, "opus");
    await setDefault(bob, "haiku");
    // Postgres keeps it, not the session.
    expect(
      await h.db.query("SELECT default_model FROM users WHERE id = $1", [
        alice.id,
      ]),
    ).toEqual([{ default_model: "opus" }]);
    expect(
      (await alice.client.req("GET", "/api/me/default-model")).body,
    ).toEqual({ defaultModel: "opus", observedDefaultModel: null });
    expect((await bob.client.req("GET", "/api/me/default-model")).body).toEqual(
      { defaultModel: "haiku", observedDefaultModel: null },
    );
    await setDefault(bob, null);
    expect(
      (await alice.client.req("GET", "/api/me/default-model")).body,
    ).toEqual({ defaultModel: "opus", observedDefaultModel: null });
    expect((await bob.client.req("GET", "/api/me/default-model")).body).toEqual(
      { defaultModel: null, observedDefaultModel: null },
    );
  });

  test("the default-model reply names the model of the user's latest turn with Claude Code's default (#386)", async () => {
    const { alice, bob, threadId } = await sharedThread();
    // Each turn's system/init names the model that its text gives.
    await connectHost(h, "host-1", {
      runner: {
        events: (start) => [
          {
            type: "system",
            subtype: "init",
            session_id: "s-386",
            // The text after the header of the web UI (#939).
            model: start.text.split("\n").at(-1),
          },
        ],
      },
    });
    const observed = async (user: ActiveUser) =>
      (await user.client.req("GET", "/api/me/default-model")).body
        .observedDefaultModel;
    const run = async (
      user: ActiveUser,
      text: string,
      extra: Record<string, unknown> = {},
    ) => {
      const reply = await send(user, threadId, { text, ...extra });
      expect(reply.status).toBe(202);
      await until(async () =>
        (await turns(user, threadId)).every(
          (turn: { status: string }) => turn.status === "completed",
        ),
      );
    };
    expect(await observed(alice)).toBeNull();
    // A chosen model, or a default that is a chosen model, names nothing.
    await run(alice, "claude-opus-5-5", { model: "opus" });
    await setDefault(alice, "haiku");
    await run(alice, "claude-haiku-5-5");
    expect(await observed(alice)).toBeNull();
    await run(alice, "claude-sonnet-5-5", { model: null });
    await run(bob, "claude-fable-5-2");
    expect(await observed(alice)).toBe("claude-sonnet-5-5");
    expect(await observed(bob)).toBe("claude-fable-5-2");
    await run(alice, "claude-opus-5-5", { model: "opus" });
    expect(await observed(alice)).toBe("claude-sonnet-5-5");
    // The latest default turn wins.
    await run(alice, "claude-sonnet-6", { model: null });
    expect(await observed(alice)).toBe("claude-sonnet-6");
    expect(await observed(bob)).toBe("claude-fable-5-2");
    expect(
      (await alice.client.req("GET", "/api/me/default-model")).body,
    ).toEqual({
      defaultModel: "haiku",
      observedDefaultModel: "claude-sonnet-6",
    });
  });
});

/**
 * Counts the timers with a delay of `ms` that start from now until
 * `restore`, such as the server's wait for `runner.accepts` (#617). A test
 * that counts the waits does not depend on the load of the machine, as a
 * check of the wall clock does (#983).
 */
function countTimers(ms: number) {
  const real = globalThis.setTimeout;
  let count = 0;
  globalThis.setTimeout = ((
    handler: () => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (delay === ms) count++;
    return real(handler, delay, ...rest);
  }) as unknown as typeof setTimeout;
  return {
    count: () => count,
    restore: () => {
      globalThis.setTimeout = real;
    },
  };
}

describe("efforts", () => {
  const send = (
    user: ActiveUser,
    threadId: string,
    extra: Record<string, unknown> = {},
  ) =>
    user.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
      ...extra,
    });
  const setDefault = async (user: ActiveUser, defaultEffort: unknown) =>
    user.client.req("PUT", "/api/me/default-effort", { defaultEffort });
  const notices = async (user: ActiveUser, threadId: string) =>
    (await user.client.req("GET", `/api/threads/${threadId}`)).body.thread
      .notices as { message: string; kind: string | null }[];
  const allDone = async (user: ActiveUser, threadId: string) =>
    (await turns(user, threadId)).every(
      (turn: { status: string }) => turn.status === "completed",
    );

  /**
   * A host that records each line the server sends to a runner. While
   * `hold` is true, the runner gets no line; `release()` delivers them.
   * The runner never gets the first `turn.start` of each turn ID in `drop`.
   */
  async function recordingHost(runner: FakeAgentRunnerOptions = {}) {
    const sent: Record<string, unknown>[] = [];
    const held: Uint8Array[] = [];
    const deliver: ((data: Uint8Array) => void)[] = [];
    const channels: StreamChannel[] = [];
    const drop = new Set<string>();
    const gate = { hold: false };
    const host = await connectHost(h, "host-1", {
      runner,
      host: {
        onStream: (open, channel) => {
          if (open.kind !== "agent-events") return channel.close("no");
          channels.push(channel);
          host.runnerFor(open.huskId).attach(channel);
          const inner = channel.onData;
          if (inner) deliver.push(inner);
          const lines = new LineDecoder();
          channel.onData = (data) => {
            for (const line of lines.push(data)) {
              const message = JSON.parse(line);
              sent.push(message);
              if (message.type === "turn.start" && drop.delete(message.turnId))
                continue;
              const bytes = encodeLine(message);
              if (gate.hold) held.push(bytes);
              else inner?.(bytes);
            }
          };
        },
      },
    });
    const release = () => {
      gate.hold = false;
      for (const bytes of held.splice(0)) deliver.at(-1)?.(bytes);
    };
    const starts = () => sent.filter((line) => line.type === "turn.start");
    return { host, sent, starts, gate, release, drop, channels };
  }

  /**
   * Makes each later read of a turn's integrations (#495) take 100 ms. A
   * read between the channel open and the `unsent` mark of a resent
   * turn.start let a stop come before the mark (#1079), so the delay makes
   * that order certain.
   */
  function slowIntegrations(): void {
    const deps = (
      h.app.services.turns as unknown as {
        deps: Pick<TurnsDeps, "integrations">;
      }
    ).deps;
    const read = deps.integrations;
    deps.integrations = async (threadId, senderUserId) => {
      await Bun.sleep(100);
      return (await read?.(threadId, senderUserId)) ?? [];
    };
  }

  /**
   * Sends a turn whose first turn.start the runner never gets, then closes
   * the channel, so the server opens a new one and sends turn.start again.
   * With `holdResend`, the runner gets no line on the new channel. With
   * `slow`, the resend reads the integrations slowly.
   */
  async function resentTurn(
    runner: FakeAgentRunnerOptions,
    holdResend: boolean,
    slow = false,
  ) {
    const { alice, threadId } = await sharedThread();
    const recording = await recordingHost(runner);
    const turnId = crypto.randomUUID();
    recording.drop.add(turnId);
    await send(alice, threadId, { turnId, effort: "high" });
    await until(() => recording.starts().length === 1);
    recording.gate.hold = holdResend;
    if (slow) slowIntegrations();
    recording.channels[0]?.close("dropped");
    // The server reopens the channel after 1 s.
    await until(() => recording.channels.length === 2, 4000);
    return { alice, threadId, turnId, ...recording };
  }

  test("a turn.start sent again to an old runner posts the notice only once", async () => {
    await h.close();
    h = await startServer({ runnerAcceptsTimeoutMs: 200 });
    const { alice, threadId, turnId, starts } = await resentTurn(
      { turnStartFields: null },
      false,
    );
    await until(() => allDone(alice, threadId));
    expect(starts().map((start) => start.turnId)).toEqual([turnId, turnId]);
    expect(starts().some((start) => "effort" in start)).toBe(false);
    expect(await notices(alice, threadId)).toEqual([
      expect.objectContaining({
        message: OLD_RUNNER_EFFORT_NOTICE,
        kind: OLD_RUNNER_EFFORT_KIND,
      }),
    ]);
  });

  test("a cancel during the resend wait stops a turn that the runner already runs", async () => {
    const { alice, threadId } = await sharedThread();
    const { host, sent, gate, release, channels } = await recordingHost({
      autoComplete: false,
    });
    const reply = await send(alice, threadId, { effort: "high" });
    const turnId = reply.body.turn.id as string;
    await until(
      async () => (await turns(alice, threadId))[0]?.startedAt !== null,
    );
    const runner = [...host.runners.values()][0] as FakeAgentRunner;
    expect(runner.running.has(turnId)).toBe(true);
    // A pump that the start of the turn kicked can still run. If it read
    // the turn as started before the update below, it would reopen the
    // channel with no turn.start, and the cancel would find a running turn
    // with no resend wait.
    await h.app.services.turns.idle();
    // As after a server restart before the server stored turn.started: the
    // server resends turn.start for a turn that the runner already runs.
    await h.db.query("UPDATE turns SET started_at = NULL WHERE id = $1", [
      turnId,
    ]);
    slowIntegrations();
    gate.hold = true;
    channels[0]?.close("dropped");
    await until(
      () => sent.filter((line) => line.type === "runner.hello").length === 2,
      4000,
    );
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    expect((await turns(alice, threadId))[0].status).toBe("cancelled");
    release();
    await until(() => !runner.running.has(turnId));
    await h.app.services.turns.idle();
    expect(runner.starts.get(turnId)).toBe(1);
    const stopAt = sent.findIndex(
      (line) => line.type === "turn.stop" && line.turnId === turnId,
    );
    expect(stopAt).toBeGreaterThan(-1);
    // No turn.start follows the stop.
    expect(
      sent
        .slice(stopAt)
        .some((line) => line.type === "turn.start" && line.turnId === turnId),
    ).toBe(false);
  });

  test("a cancel during the wait for the report on a resent turn.start sends no turn.start", async () => {
    const { alice, threadId, turnId, host, sent, starts, release } =
      await resentTurn({}, true, true);
    // The second runner.hello is out, so the resend waits for the report.
    await until(
      () => sent.filter((line) => line.type === "runner.hello").length === 2,
    );
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    expect((await turns(alice, threadId))[0].status).toBe("cancelled");
    release();
    // The pump holds the thread's lock until sendStart is done.
    await h.app.services.turns.idle();
    expect([...host.runners.values()][0]?.hellos).toBe(2);
    // The host gets the server's lines in order, so the next turn's
    // turn.start comes after any resent turn.start of the cancelled turn.
    const next = await send(alice, threadId);
    await until(() =>
      starts().some((start) => start.turnId === next.body.turn.id),
    );
    expect(starts().map((start) => start.turnId)).toEqual([
      turnId,
      next.body.turn.id,
    ]);
    expect([...host.runners.values()][0]?.starts.has(turnId)).toBe(false);
  });

  test("turn.start has the message's effort, else the sender's default; without one it has no effort key", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const { host, sent, starts } = await recordingHost();
    expect((await setDefault(alice, "high")).body).toEqual({
      defaultEffort: "high",
    });
    const sentTurns = [
      await send(alice, threadId, { effort: "max" }),
      await send(alice, threadId),
      await send(bob, threadId),
      await send(alice, threadId, { effort: null }),
    ];
    for (const reply of sentTurns) expect(reply.status).toBe(202);
    const ids = sentTurns.map((reply) => reply.body.turn.id as string);
    await until(() => allDone(alice, threadId));
    expect(
      ids.map((id) => {
        const start = starts().find((line) => line.turnId === id);
        return start && "effort" in start ? start.effort : "no key";
      }),
    ).toEqual(["max", "high", "no key", "no key"]);
    const runner = [...host.runners.values()][0];
    expect(ids.map((id) => runner?.efforts.get(id))).toEqual([
      "max",
      "high",
      undefined,
      undefined,
    ]);
    expect(
      (await turns(bob, threadId)).map(
        (turn: { effort: unknown }) => turn.effort,
      ),
    ).toEqual(["max", "high", null, null]);
    // One channel, so one runner.hello, before turn.resume.
    expect(sent.slice(0, 2).map((line) => line.type)).toEqual([
      "runner.hello",
      "turn.resume",
    ]);
    expect(runner?.hellos).toBe(1);
    expect(await notices(alice, threadId)).toEqual([]);
  });

  test("turnIdEnv: true goes only to a runner that accepts it; an old runner gets turns without it after one wait for its report (#617)", async () => {
    await h.close();
    const wait = 1500;
    h = await startServer({ runnerAcceptsTimeoutMs: wait });
    const { alice, threadId } = await sharedThread();
    const { host, starts } = await recordingHost({ turnStartFields: null });
    const waits = countTimers(wait);
    try {
      await send(alice, threadId);
      await until(() => allDone(alice, threadId), wait + 3000);
      // The first turn.start waits once for the runner's report.
      expect(waits.count()).toBe(1);
      await send(alice, threadId, { effort: null });
      await until(() => allDone(alice, threadId));
    } finally {
      waits.restore();
    }
    // The second turn.start on the channel does not wait again.
    expect(waits.count()).toBe(1);
    expect(starts()).toHaveLength(2);
    expect(starts().some((start) => "turnIdEnv" in start)).toBe(false);
    expect(starts().some((start) => "effort" in start)).toBe(false);
    expect([...host.runners.values()][0]?.refusedStarts).toEqual([]);
    expect(await notices(alice, threadId)).toEqual([]);
  });

  test("a runner that accepts turnIdEnv gets turnIdEnv: true in each turn.start (#617)", async () => {
    const { alice, threadId } = await sharedThread();
    const { host, starts } = await recordingHost();
    await send(alice, threadId);
    await send(alice, threadId);
    await until(() => allDone(alice, threadId));
    expect(starts()).toHaveLength(2);
    expect(starts().every((start) => start.turnIdEnv === true)).toBe(true);
    expect([...host.runners.values()][0]?.refusedStarts).toEqual([]);
  });

  test("a turn with an effort on an old runner runs without it and shows a notice; the channel waits once", async () => {
    await h.close();
    const wait = 1500;
    h = await startServer({ runnerAcceptsTimeoutMs: wait });
    const { alice, threadId } = await sharedThread();
    const { host, starts } = await recordingHost({ turnStartFields: null });
    const waits = countTimers(wait);
    const ids: string[] = [];
    try {
      const first = await send(alice, threadId, { effort: "high" });
      ids.push(first.body.turn.id);
      await until(() => allDone(alice, threadId), wait + 3000);
      // The first turn.start waits once for the runner's report.
      expect(waits.count()).toBe(1);
      const second = await send(alice, threadId, { effort: "low" });
      ids.push(second.body.turn.id);
      await until(() => allDone(alice, threadId));
    } finally {
      waits.restore();
    }
    // The second turn.start on the channel does not wait again.
    expect(waits.count()).toBe(1);
    expect(starts().map((start) => start.turnId)).toEqual(ids);
    expect(starts().some((start) => "effort" in start)).toBe(false);
    const runner = [...host.runners.values()][0];
    expect(runner?.refusedStarts).toEqual([]);
    expect(runner?.hellos).toBe(1);
    // The turn keeps the effort its sender chose.
    expect(
      (await turns(alice, threadId)).map(
        (turn: { effort: unknown }) => turn.effort,
      ),
    ).toEqual(["high", "low"]);
    expect(await notices(alice, threadId)).toEqual(
      [
        { message: OLD_RUNNER_EFFORT_NOTICE, kind: OLD_RUNNER_EFFORT_KIND },
        { message: OLD_RUNNER_EFFORT_NOTICE, kind: OLD_RUNNER_EFFORT_KIND },
      ].map((notice) => expect.objectContaining(notice)),
    );
  });

  test("a turn with an effort waits for a slow runner's report and then sends the effort", async () => {
    const { alice, threadId } = await sharedThread();
    const { host, starts, gate, release } = await recordingHost();
    gate.hold = true;
    const reply = await send(alice, threadId, { effort: "xhigh" });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await Bun.sleep(100);
    expect(starts()).toEqual([]);
    release();
    await until(() => allDone(alice, threadId));
    expect(starts()).toEqual([
      expect.objectContaining({ turnId: reply.body.turn.id, effort: "xhigh" }),
    ]);
    expect([...host.runners.values()][0]?.efforts.get(reply.body.turn.id)).toBe(
      "xhigh",
    );
    expect(await notices(alice, threadId)).toEqual([]);
  });

  for (const how of ["a cancel", "a husk stop"] as const) {
    test(`${how} during the wait for the runner's report sends no turn.start`, async () => {
      const { alice, threadId } = await sharedThread();
      const { host, sent, starts, gate, release } = await recordingHost();
      gate.hold = true;
      const reply = await send(alice, threadId, { effort: "high" });
      const turnId = reply.body.turn.id as string;
      // runner.hello is out, so sendStart waits for the report.
      await until(() => sent.some((line) => line.type === "runner.hello"));
      let cancelled: Promise<unknown> = Promise.resolve();
      let commit = () => {};
      if (how === "a cancel") {
        // Hold the cancel's commit, so the turn still reads as running
        // after the wait, and only `unsent` shows the stop.
        const transaction = h.db.transaction;
        let entered = false;
        const held = new Promise<void>((resolve) => {
          commit = resolve;
        });
        h.db.transaction = (async (fn) => {
          entered = true;
          await held;
          return transaction(fn);
        }) as typeof transaction;
        cancelled = alice.client.req(
          "POST",
          `/api/threads/${threadId}/turns/${turnId}/cancel`,
          {},
        );
        await until(() => entered);
        h.db.transaction = transaction;
      } else {
        // A stop report ends the turn here and keeps the channel open.
        const [huskId] = [...host.agent.husks.keys()] as string[];
        await h.app.services.turns.huskState("host-1", {
          type: "husk.state",
          huskId: huskId as string,
          state: "stopped",
          at: new Date(h.clock.t).toISOString(),
        });
        await until(
          async () => (await turns(alice, threadId))[0]?.status !== "running",
        );
      }
      release();
      // The pump holds the thread's lock until sendStart is done.
      await h.app.services.turns.idle();
      expect([...host.runners.values()][0]?.hellos).toBe(1);
      commit();
      await cancelled;
      expect((await turns(alice, threadId))[0].status).toBe(
        how === "a cancel" ? "cancelled" : "failed",
      );
      // The host gets the server's lines in order, so the next turn's
      // turn.start comes after any turn.start of the stopped turn.
      const next = await send(alice, threadId);
      await until(() =>
        starts().some((start) => start.turnId === next.body.turn.id),
      );
      expect(starts().map((start) => start.turnId)).toEqual([
        next.body.turn.id,
      ]);
    });
  }

  test("an effort outside the schema gets 400 and starts no turn", async () => {
    const { alice, threadId } = await sharedThread();
    for (const effort of ["ultracode", "MAX", "minimal", "", 3]) {
      const reply = await send(alice, threadId, { effort });
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe("invalid-request");
      expect((await setDefault(alice, effort)).status).toBe(400);
    }
    expect((await setDefault(alice, undefined)).status).toBe(400);
    expect(await turns(alice, threadId)).toHaveLength(0);
    const mine = await alice.client.req("GET", "/api/me/default-effort");
    expect(mine.body).toEqual({ defaultEffort: null });
  });

  test("a user sets and clears a default effort, and reads only their own", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const read = async (user: ActiveUser) =>
      (await user.client.req("GET", "/api/me/default-effort")).body;
    expect(await read(alice)).toEqual({ defaultEffort: null });
    await setDefault(alice, "max");
    await setDefault(bob, "low");
    expect(
      await h.db.query("SELECT default_effort FROM users WHERE id = $1", [
        alice.id,
      ]),
    ).toEqual([{ default_effort: "max" }]);
    expect(await read(alice)).toEqual({ defaultEffort: "max" });
    expect(await read(bob)).toEqual({ defaultEffort: "low" });
    expect((await setDefault(bob, null)).body).toEqual({
      defaultEffort: null,
    });
    expect(await read(alice)).toEqual({ defaultEffort: "max" });
    expect(await read(bob)).toEqual({ defaultEffort: null });
  });

  test("the turn's effort reaches Anthropic through the model proxy", async () => {
    const { alice, threadId } = await sharedThread();
    const { host } = await recordingHost({ autoComplete: false });
    const reply = await send(alice, threadId, { effort: "xhigh" });
    const turnId = reply.body.turn.id as string;
    const [huskId] = await until(() => host.agent.husks.size === 1).then(
      () => [...host.agent.husks.keys()] as string[],
    );
    const runner = host.runnerFor(huskId as string);
    await until(() => runner.running.has(turnId));
    // Claude Code with `--effort xhigh` sends it as `output_config.effort`
    // (#225). The fake runner has no Claude Code, so make that call here.
    const token = await host.agent.requestTurnToken(huskId as string);
    if (!token.ok || token.kind !== "turn") throw new Error("no token");
    const response = await fetch(`${h.huskBase}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token.token, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-test",
        stream: true,
        messages: [],
        output_config: { effort: runner.efforts.get(turnId) },
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(JSON.parse(h.anthropic.calls.at(-1)?.body ?? "{}")).toMatchObject({
      output_config: { effort: "xhigh" },
    });
    runner.finishTurns();
  });
});

describe("GitHub tokens", () => {
  test("a husk gets a token only for its project's repo, as the thread's creator", async () => {
    const { bob, threadId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Push it",
    });
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const ok = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "write",
    });
    // Bob sent the message, but the branch is pushed as alice, the creator.
    expect(ok).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "creator", login: "alice-gh" },
    });
    const other = await host.agent.requestGithubToken(huskId as string, {
      repo: "scratch-org/other-repo",
      permission: "read",
    });
    expect(other).toMatchObject({
      ok: false,
      error: { code: "repo-not-allowed" },
    });
    // The husk gets a token narrowed to the repo and permission, never the
    // creator's full user token, which stays sealed in Postgres.
    if (!ok.ok || ok.kind !== "github") throw new Error("no token");
    // The first is the spawn's clone token (#64).
    expect(gitScoped().map((s) => s.permission)).toEqual(["read", "write"]);
    const scoped = gitScoped()[1];
    expect(scoped).toMatchObject({
      token: ok.token,
      repo: REPO,
      permission: "write",
    });
    expect(ok.token).not.toBe(scoped?.from);
    const stored = JSON.stringify(
      await h.db.query("SELECT * FROM github_connections"),
    );
    expect(stored).not.toContain(scoped?.from as string);
    // After the turn ends, the husk gets no GitHub token. The runner must
    // have the turn, or it ignores the turn.stop of the cancel (#895).
    await untilRunnerHas(host, huskId as string, turnId);
    await bob.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "cancelled",
    );
    const late = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "read",
    });
    expect(late).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  describe("the relay gh token (#269)", () => {
    /** alice's turn on a thread of a project with `identity`, running. */
    async function ghTurn(identity: "creator" | "bot" = "creator") {
      const shared = await sharedThread(identity);
      const host = await connectHost(h, "host-1", {
        runner: { autoComplete: false },
      });
      const turnId = crypto.randomUUID();
      await shared.alice.client.req(
        "POST",
        `/api/threads/${shared.threadId}/messages`,
        { turnId, text: "Open the PR" },
      );
      const runner = await runnerOf(host, shared.threadId, turnId);
      const [husk] = await h.db.query<{ id: string }>(
        "SELECT id FROM husks WHERE thread_id = $1",
        [shared.threadId],
      );
      return { ...shared, host, turnId, runner, huskId: husk?.id as string };
    }

    /** The runner of the thread's husk, when it runs the turn. */
    async function runnerOf(
      host: Awaited<ReturnType<typeof connectHost>>,
      threadId: string,
      turnId: string,
    ) {
      let huskId = "";
      await until(async () => {
        const [row] = await h.db.query<{ id: string }>(
          "SELECT id FROM husks WHERE thread_id = $1",
          [threadId],
        );
        huskId = row?.id ?? "";
        return huskId !== "" && host.runners.has(huskId);
      });
      const runner = host.runnerFor(huskId);
      await until(() => runner.running.has(turnId));
      return runner;
    }

    const ghAsk = (
      t: Awaited<ReturnType<typeof ghTurn>>,
      huskId = t.huskId,
      turnId = t.turnId,
    ) =>
      t.host.agent.requestGithubToken(
        huskId,
        { repo: REPO, permission: "gh" },
        turnId,
      );

    const ghMade = () =>
      h.github.scoped.filter((s) => s.permission === "gh").length +
      h.github.minted.filter((m) => m.permission === "gh").length;

    test("a husk that names the running turn of another husk on the same host gets no gh token", async () => {
      const a = await ghTurn();
      const other = await a.alice.client.req("POST", "/api/threads", {
        projectId: a.projectId,
        title: "Other work",
      });
      expect(other.status).toBe(201);
      const otherThread = other.body.thread.id as string;
      const otherTurn = crypto.randomUUID();
      await a.alice.client.req("POST", `/api/threads/${otherThread}/messages`, {
        turnId: otherTurn,
        text: "Other",
      });
      await runnerOf(a.host, otherThread, otherTurn);
      const [otherHusk] = await h.db.query<{ id: string }>(
        "SELECT id FROM husks WHERE thread_id = $1",
        [otherThread],
      );
      expect(otherHusk?.id).not.toBe(a.huskId);
      const made = ghMade();
      // Husk A names the turn of husk B, and B names the turn of A.
      expect(await ghAsk(a, a.huskId, otherTurn)).toMatchObject({
        ok: false,
        error: { code: "no-active-turn" },
      });
      expect(await ghAsk(a, otherHusk?.id as string, a.turnId)).toMatchObject({
        ok: false,
        error: { code: "no-active-turn" },
      });
      expect(ghMade()).toBe(made);
      // Each husk still gets the token of its own turn.
      expect(await ghAsk(a)).toMatchObject({
        ok: true,
        token: await turnGhToken(a.turnId),
      });
    });

    test("after a re-point during the turn, the gh token is a new one for the new repo, and the old one is revoked", async () => {
      const t = await ghTurn();
      const first = (await turnGhToken(t.turnId)) as string;
      expect(await ghAsk(t)).toMatchObject({ ok: true, token: first });
      const MOVED = "new-org/renamed-repo";
      h.github.reach.set("alice-gh", [
        {
          id: 9001,
          repo: MOVED,
          private: true,
          defaultBranch: "main",
          installationId: 88,
        },
      ]);
      const moved = await t.alice.client.req(
        "PATCH",
        `/api/projects/${t.projectId}`,
        { repo: MOVED },
      );
      expect(moved.status).toBe(200);
      // The husk's clone still has the old name, which is allowed.
      const after = await ghAsk(t);
      if (!after.ok || after.kind !== "github") throw new Error("no token");
      expect(after.token).not.toBe(first);
      expect(h.github.scoped.at(-1)).toMatchObject({
        token: after.token,
        repo: MOVED,
        permission: "gh",
      });
      await until(() => h.github.revoked.some((r) => r.token === first));
      expect(await ghAsk(t)).toMatchObject({ token: after.token });
    });

    test("after a change from the creator to the bot during the turn, the gh token is the bot's, and the creator's is revoked", async () => {
      const t = await ghTurn("creator");
      const first = (await turnGhToken(t.turnId)) as string;
      expect(await ghAsk(t)).toMatchObject({
        ok: true,
        token: first,
        identity: { kind: "creator", login: "alice-gh" },
      });
      const toBot = await t.alice.client.req(
        "PATCH",
        `/api/projects/${t.projectId}`,
        { githubIdentity: "bot" },
      );
      expect(toBot.status).toBe(200);
      const after = await ghAsk(t);
      expect(after).toMatchObject({
        ok: true,
        identity: { kind: "bot", login: h.github.botLogin },
      });
      if (!after.ok || after.kind !== "github") throw new Error("no token");
      expect(after.token).not.toBe(first);
      expect(h.github.minted.at(-1)).toEqual({
        installationId: 77,
        repo: REPO,
        permission: "gh",
      });
      await until(() => h.github.revoked.some((r) => r.token === first));
      expect(h.github.revoked).toContainEqual({
        token: first,
        identity: "creator",
      });
    });

    test("a running turn whose turn token expired gets no gh token", async () => {
      const t = await ghTurn();
      expect(await ghAsk(t)).toMatchObject({ ok: true });
      h.advance(TURN_TOKEN_TTL_MS + 60_000);
      const [turn] = await h.db.query(
        "SELECT status FROM turns WHERE id = $1",
        [t.turnId],
      );
      expect(turn?.status).toBe("running");
      const made = ghMade();
      expect(await ghAsk(t)).toMatchObject({
        ok: false,
        error: { code: "no-active-turn" },
      });
      expect(ghMade()).toBe(made);
    });

    test("a turn that ends while GitHub makes its new gh token gets that token revoked, not served or kept", async () => {
      const t = await ghTurn();
      const first = (await turnGhToken(t.turnId)) as string;
      // The first token expires soon, so the next request makes a new one.
      h.advance(56 * 60 * 1000);
      let release = () => {};
      h.github.hold = new Promise((resolve) => {
        release = resolve;
      });
      // Straight to Turns: the hub answers a host's frames in order, so a
      // request through the host would hold back the runner's turn.ended.
      const asked = h.app.services.turns.token("host-1", {
        type: "token.request",
        requestId: crypto.randomUUID(),
        huskId: t.huskId,
        request: {
          kind: "github",
          repo: REPO,
          permission: "gh",
          turnId: t.turnId,
        },
      });
      await until(() => h.github.holding === 1);
      await t.alice.client.req(
        "POST",
        `/api/threads/${t.threadId}/turns/${t.turnId}/cancel`,
        {},
      );
      await until(
        async () =>
          (await turns(t.alice, t.threadId))[0]?.status === "cancelled",
      );
      release();
      expect(await asked).toMatchObject({
        ok: false,
        error: { code: "no-active-turn" },
      });
      const made = h.github.scoped.filter((s) => s.permission === "gh");
      expect(made).toHaveLength(2);
      const late = made[1]?.token as string;
      await until(() => h.github.revoked.length === 2);
      expect(h.github.revoked).toEqual(
        expect.arrayContaining([
          { token: first, identity: "creator" },
          { token: late, identity: "creator" },
        ]),
      );
      expect(
        await h.db.query(
          "SELECT 1 FROM turn_tokens WHERE gh_token_sealed IS NOT NULL",
        ),
      ).toEqual([]);
    });

    /**
     * Starts alice's turn with the turn-start gh mint held (#1002). Gives
     * the turn, its husk, the host, and `release` for that hold.
     */
    async function heldStart() {
      const shared = await sharedThread("creator");
      let release = () => {};
      h.github.hold = new Promise((resolve) => {
        release = resolve;
      });
      const host = await connectHost(h, "host-1", {
        runner: { autoComplete: false },
      });
      const turnId = crypto.randomUUID();
      await shared.alice.client.req(
        "POST",
        `/api/threads/${shared.threadId}/messages`,
        { turnId, text: "Open the PR" },
      );
      await until(() => h.github.holding === 1);
      const [turn] = await h.db.query<{ status: string; husk_id: string }>(
        "SELECT status, husk_id FROM turns WHERE id = $1",
        [turnId],
      );
      expect(turn?.status).toBe("running");
      return {
        ...shared,
        host,
        turnId,
        huskId: turn?.husk_id as string,
        release,
      };
    }

    /** A relay gh request for `turnId`, straight to Turns. */
    const relayAsk = (huskId: string, turnId: string) =>
      h.app.services.turns.token("host-1", {
        type: "token.request",
        requestId: crypto.randomUUID(),
        huskId,
        request: { kind: "github", repo: REPO, permission: "gh", turnId },
      });

    /** The checks after both gh tokens are made: one live, one revoked. */
    async function oneLive(
      t: Awaited<ReturnType<typeof heldStart>>,
      relayToken: string,
    ) {
      const gh = () => h.github.scoped.filter((s) => s.permission === "gh");
      await until(() => gh().length === 2);
      const made = gh();
      const startToken = made.find((m) => m.token !== relayToken)
        ?.token as string;
      await until(() => h.github.revoked.length === 1);
      await h.app.services.turns.idle();
      // The turn-start token is revoked; the relay's token stays, and the
      // turn starts with it.
      expect(h.github.revoked).toEqual([
        { token: startToken, identity: "creator" },
      ]);
      await until(
        () => t.host.runners.get(t.huskId)?.running.has(t.turnId) === true,
      );
      const runner = t.host.runnerFor(t.huskId);
      // turn.start carries no gh token (#1003): the relay serves it.
      expect(runner.ghTokens.get(t.turnId)).toBeNull();
      const [row] = await h.db.query<{ gh_token_sealed: string }>(
        "SELECT gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
        [t.turnId],
      );
      expect(
        await h.box.open(row?.gh_token_sealed as string, `gh:${t.turnId}`),
      ).toBe(relayToken);
    }

    test("a relay gh token made while the turn-start mint waits stays, and the turn-start token is revoked (#1002)", async () => {
      const t = await heldStart();
      // Only the turn-start mint waits; the relay's mint does not.
      h.github.hold = undefined;
      const asked = await relayAsk(t.huskId, t.turnId);
      if (!asked.ok || asked.kind !== "github") throw new Error("no token");
      t.release();
      await oneLive(t, asked.token);
    });

    test("a turn-start mint that ends while the relay makes a gh token does not write over it (#1002)", async () => {
      const t = await heldStart();
      let releaseRelay = () => {};
      h.github.hold = new Promise((resolve) => {
        releaseRelay = resolve;
      });
      // The relay reads the empty row, and then waits for GitHub.
      const asked = relayAsk(t.huskId, t.turnId);
      await until(() => h.github.holding === 2);
      t.release();
      // Time for a turn-start save that does not wait for the relay's lock.
      for (let i = 0; i < 20; i++) await Bun.sleep(1);
      releaseRelay();
      const answer = await asked;
      if (!answer.ok || answer.kind !== "github") throw new Error("no token");
      await oneLive(t, answer.token);
    });
  });

  test("after a re-point, a husk that asks with the old name gets a token for the new repo; a name the project never had is refused", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Push it",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const before = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "write",
    });
    if (!before.ok || before.kind !== "github") throw new Error("no token");
    const MOVED = "new-org/renamed-repo";
    h.github.reach.set("alice-gh", [
      {
        id: 9001,
        repo: MOVED,
        private: true,
        defaultBranch: "main",
        installationId: 88,
      },
    ]);
    const moved = await alice.client.req(
      "PATCH",
      `/api/projects/${projectId}`,
      {
        repo: MOVED,
      },
    );
    expect(moved.status).toBe(200);

    // The husk's token is for the old repo, so it gets a new one, the same
    // for both names, and the old one is revoked (#43).
    const after = [];
    for (const repo of [REPO, MOVED]) {
      const ok = await host.agent.requestGithubToken(huskId as string, {
        repo,
        permission: "write",
      });
      if (!ok.ok || ok.kind !== "github") throw new Error("no token");
      after.push(ok.token);
      expect(h.github.scoped.at(-1)).toMatchObject({
        repo: MOVED,
        permission: "write",
      });
    }
    expect(after[0]).not.toBe(before.token);
    expect(after[1]).toBe(after[0]);
    await until(() => h.github.revoked.length === 1);
    expect(h.github.revoked).toEqual([
      { token: before.token, identity: "creator" },
    ]);
    const never = await host.agent.requestGithubToken(huskId as string, {
      repo: "scratch-org/other-repo",
      permission: "read",
    });
    expect(never).toMatchObject({
      ok: false,
      error: { code: "repo-not-allowed" },
    });
    // The spawn's clone token (#64) and the two write tokens.
    expect(gitScoped()).toHaveLength(3);
  });

  test("after the project's identity changes, a husk gets a new git token, and the old one is revoked as its old identity (#43)", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Push it",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const write = async () => {
      const reply = await host.agent.requestGithubToken(huskId as string, {
        repo: REPO,
        permission: "write",
      });
      if (!reply.ok || reply.kind !== "github") throw new Error("no token");
      return reply;
    };
    const before = await write();
    expect(before.identity.kind).toBe("creator");
    const toBot = await alice.client.req(
      "PATCH",
      `/api/projects/${projectId}`,
      {
        githubIdentity: "bot",
      },
    );
    expect(toBot.status).toBe(200);
    const after = await write();
    expect(after.identity).toEqual({ kind: "bot", login: h.github.botLogin });
    expect(after.token).not.toBe(before.token);
    await until(() => h.github.revoked.some((r) => r.token === before.token));
    expect(h.github.revoked).toContainEqual({
      token: before.token,
      identity: "creator",
    });
    expect((await write()).token).toBe(after.token);
  });

  test("while a spawn runs, a creating husk gets only a read token for its project's repo", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    // The spawn job stays open, as it does while a real host clones the repo.
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1");
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Clone it",
    });
    await until(() => host.agent.runningJobIds.length === 1);
    const [husk] = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(husk?.state).toBe("creating");
    expect((await turns(alice, threadId))[0]?.status).toBe("queued");
    const huskId = husk?.id as string;

    const read = await host.agent.requestGithubToken(huskId, {
      repo: REPO.toUpperCase(),
      permission: "read",
    });
    expect(read).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "creator", login: "alice-gh" },
    });
    expect(h.github.scoped.at(-1)).toMatchObject({
      repo: REPO,
      permission: "read",
    });

    const write = await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "write",
    });
    expect(write).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    const other = await host.agent.requestGithubToken(huskId, {
      repo: "scratch-org/other-repo",
      permission: "read",
    });
    expect(other).toMatchObject({
      ok: false,
      error: { code: "repo-not-allowed" },
    });
    const turn = await host.agent.requestTurnToken(huskId);
    expect(turn).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    expect(h.github.scoped).toHaveLength(1);

    // With no queued or running turn, the creating husk gets no token.
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    const late = await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "read",
    });
    expect(late).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  /** A thread whose first turn is queued while host-1 spawns its husk. */
  async function creatingHusk() {
    const shared = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
      runner: { autoComplete: false },
    });
    await readyTemplate(h, shared.projectId, "host-1");
    const turnId = crypto.randomUUID();
    await shared.alice.client.req(
      "POST",
      `/api/threads/${shared.threadId}/messages`,
      { turnId, text: "Clone it" },
    );
    await until(() => host.agent.runningJobIds.length === 1);
    const [husk] = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM husks WHERE thread_id = $1",
      [shared.threadId],
    );
    expect(husk?.state).toBe("creating");
    return { ...shared, host, turnId, huskId: husk?.id as string };
  }

  const readToken = (
    agent: Awaited<ReturnType<typeof connectHost>>["agent"],
    huskId: string,
  ) => agent.requestGithubToken(huskId, { repo: REPO, permission: "read" });

  test("a gh token request during the clone before a turn gets no token, and mints nothing (#993, #269)", async () => {
    const { host, huskId, turnId } = await creatingHusk();
    const scoped = h.github.scoped.length;
    const minted = h.github.minted.length;
    for (const named of [undefined, turnId]) {
      expect(
        await host.agent.requestGithubToken(
          huskId,
          { repo: REPO, permission: "gh" },
          named,
        ),
      ).toMatchObject({ ok: false, error: { code: "no-active-turn" } });
    }
    expect(h.github.scoped.length).toBe(scoped);
    expect(h.github.minted.length).toBe(minted);
    expect(
      await h.db.query("SELECT * FROM husk_git_tokens WHERE permission = 'gh'"),
    ).toEqual([]);
    // The clone itself still gets its read token.
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: true,
      kind: "github",
    });
  });

  test("a host gets no token and changes no state for a husk on another host", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    const other = await connectHost(h, "host-2");

    const requests = [
      { kind: "github", repo: REPO, permission: "read" },
      { kind: "github", repo: REPO, permission: "write" },
      { kind: "turn" },
    ] as const;
    /**
     * host-2 asks for each kind of token, through its connection and straight
     * to Turns, and gets the answer for an unknown husk.
     */
    const expectRefused = async () => {
      const replies = [
        await readToken(other.agent, huskId),
        await other.agent.requestGithubToken(huskId, {
          repo: REPO,
          permission: "write",
        }),
        await other.agent.requestTurnToken(huskId),
      ];
      for (const request of requests) {
        replies.push(
          await h.app.services.turns.token("host-2", {
            type: "token.request",
            requestId: crypto.randomUUID(),
            huskId,
            request,
          }),
        );
      }
      for (const reply of replies) {
        expect(reply).toEqual({
          ok: false,
          error: {
            code: "no-active-turn",
            message: "This host has no such husk.",
          },
        });
      }
    };

    // While the husk is creating, host-1 gets a read token and host-2 gets none.
    expect(await readToken(host.agent, huskId)).toMatchObject({ ok: true });
    await expectRefused();
    expect(h.github.scoped).toHaveLength(1);

    host.agent.completeJobs();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    expect(await host.agent.requestTurnToken(huskId)).toMatchObject({
      ok: true,
    });
    await expectRefused();
    expect(gitScoped()).toHaveLength(1);
    expect(h.lines.join("\n")).toContain(
      "token refused: the husk is on another host",
    );

    // A report from host-2 does not delete host-1's husk or end its turn.
    await h.app.services.turns.huskState("host-2", {
      type: "husk.state",
      huskId,
      state: "deleted",
      at: new Date().toISOString(),
    });
    const [husk] = await h.db.query("SELECT state FROM husks WHERE id = $1", [
      huskId,
    ]);
    expect(husk?.state).toBe("running");
    expect((await turns(alice, threadId))[0]?.status).toBe("running");
  });

  test("a creating husk gets no read token after its spawn fails", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    // The fake host fails a spawn for a husk it already has.
    host.agent.husks.set(huskId, "running");
    host.agent.completeJobs();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a capacity report during a spawn does not free its room until the spawn ends (#601)", async () => {
    const { alice, threadId, projectId, host } = await creatingHusk();
    const [project] = await h.db.query<{ husk_size: HuskSize }>(
      "SELECT husk_size FROM projects WHERE id = $1",
      [projectId],
    );
    const size = project?.husk_size as HuskSize;
    const hub = h.app.services.hub;
    // The fake host reports the same room on each connect, so a report does
    // not show the husk.
    const free = hub.capacity("host-1");
    if (!free) throw new Error("no capacity");
    const all = {
      size: {
        cpus: free.cpus.free,
        memoryMiB: free.memoryMiB.free,
        diskGiB: free.diskGiB.free,
      },
      gpus: 0,
    };
    const rest = {
      size: {
        cpus: all.size.cpus - size.cpus,
        memoryMiB: all.size.memoryMiB - size.memoryMiB,
        diskGiB: all.size.diskGiB - size.diskGiB,
      },
      gpus: 0,
    };
    /** A new connection of the fake host sends a new capacity report. */
    const report = async () => {
      const before = hub.capacity("host-1");
      await host.connect();
      await until(() => {
        const now = hub.capacity("host-1");
        return now !== undefined && now !== before;
      });
    };
    await report();
    // The spawn runs, so its room stays reserved: the rest is free, and
    // not more.
    expect(hub.place(all)).toBeUndefined();
    expect(hub.place(rest)).toBe("host-1");
    await report();
    host.agent.completeJobs();
    // The turn runs after the spawn ended.
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    // The room stays reserved until the next report, which frees it.
    expect(hub.place(all)).toBeUndefined();
    await report();
    expect(hub.place(all)).toBe("host-1");
  });

  test("a failure between place and hold holds no room after the next capacity report (#601)", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
      runner: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1");
    const hub = h.app.services.hub;
    await until(() => hub.capacity("host-1") !== undefined);
    const free = hub.capacity("host-1");
    if (!free) throw new Error("no capacity");
    const all = {
      size: {
        cpus: free.cpus.free,
        memoryMiB: free.memoryMiB.free,
        diskGiB: free.diskGiB.free,
      },
      gpus: 0,
    };
    // The INSERT of the new husk, after `place`, fails one time.
    const db = h.app.services.db;
    const query = db.query;
    let thrown = false;
    db.query = (async (text: string, params?: unknown[]) => {
      if (text.includes("INSERT INTO husks")) {
        db.query = query;
        thrown = true;
        throw new Error("test: insert failed");
      }
      return query(text, params);
    }) as typeof query;
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Clone it",
    });
    await until(() =>
      h.lines.some((line) => line.includes("thread pump failed")),
    );
    expect(thrown).toBe(true);
    // place reserved the room, and nothing holds it.
    expect(hub.place(all)).toBeUndefined();
    // Cancel the queued turn, so no retry places the husk again.
    const cancelled = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
    );
    expect(cancelled.status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    expect(host.agent.runningJobIds).toHaveLength(0);
    const before = hub.capacity("host-1");
    await host.connect();
    await until(() => {
      const now = hub.capacity("host-1");
      return now !== undefined && now !== before;
    });
    expect(hub.place(all)).toBe("host-1");
  });

  test("a creating husk gets no read token after its spawn times out", async () => {
    await h.close();
    h = await startServer({ jobTimeoutMs: 500 });
    const { alice, threadId, host, huskId } = await creatingHusk();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(HOST_TIMEOUT_REASON);
    // The spawn may still finish, so the husk stays creating.
    const [husk] = await h.db.query("SELECT state FROM husks WHERE id = $1", [
      huskId,
    ]);
    expect(husk?.state).toBe("creating");
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a creating husk gets no read token after its thread is deleted", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    expect(await readToken(host.agent, huskId)).toMatchObject({ ok: true });
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a bot project gets a repo-scoped installation token", async () => {
    const { alice, threadId } = await sharedThread("bot");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    // The turn mints its gh token after it is running, so wait for the mint,
    // not only for the status (#796).
    await until(async () => h.github.minted.some((m) => m.permission === "gh"));
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const ok = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "read",
    });
    expect(ok).toMatchObject({
      ok: true,
      identity: { kind: "bot", login: "hd-test[bot]" },
    });
    // The read token is the spawn's clone token (#64), which the husk reuses.
    expect(h.github.minted).toEqual([
      { installationId: 77, repo: REPO, permission: "read" },
      { installationId: 77, repo: REPO, permission: "gh" },
    ]);
  });

  test("each turn gets its own gh token as the creator, and the token is revoked when the turn ends", async () => {
    const { alice, bob, threadId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const first = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: first,
      text: "Open a PR",
    });
    await until(async () => host.runners.size === 1);
    const runner = [...host.runners.values()][0] as FakeAgentRunner;
    await until(async () => runner.running.has(first));
    // Bob sent it, but gh acts as alice, the creator, with gh access only.
    const ghToken = await turnGhToken(first);
    // turn.start carries no gh token (#1003): only the relay serves it.
    expect(runner.ghTokens.get(first)).toBeNull();
    const ghScoped = () => h.github.scoped.filter((s) => s.permission === "gh");
    expect(ghScoped()).toEqual([
      expect.objectContaining({ token: ghToken, repo: REPO, permission: "gh" }),
    ]);
    // Postgres keeps it sealed only.
    const sealed = JSON.stringify(
      await h.db.query("SELECT * FROM turn_tokens"),
    );
    expect(sealed).not.toContain(ghToken as string);
    expect(h.github.revoked).toEqual([]);

    await bob.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${first}/cancel`,
      {},
    );
    await until(async () => h.github.revoked.length === 1);
    expect(h.github.revoked).toEqual([
      { token: ghToken as string, identity: "creator" },
    ]);
    expect(
      await h.db.query(
        "SELECT 1 FROM turn_tokens WHERE gh_token_sealed IS NOT NULL",
      ),
    ).toEqual([]);

    // The next turn gets a new token.
    const second = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: second,
      text: "Again",
    });
    await until(async () => runner.running.has(second));
    const next = await turnGhToken(second);
    expect(next).toBe(ghScoped()[1]?.token as string);
    expect(next).not.toBe(ghToken);
    runner.finishTurns();
    await until(async () => h.github.revoked.length === 2);
    expect(h.github.revoked[1]).toEqual({
      token: next as string,
      identity: "creator",
    });
  });

  test("a bot project's turn gets an installation gh token, revoked as the bot", async () => {
    const { alice, threadId } = await sharedThread("bot");
    const host = await connectHost(h, "host-1");
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "x",
    });
    await until(async () => h.github.revoked.length === 1);
    // The spawn's clone token (#64), then the turn's gh token.
    expect(h.github.minted).toEqual([
      { installationId: 77, repo: REPO, permission: "read" },
      { installationId: 77, repo: REPO, permission: "gh" },
    ]);
    const runner = [...host.runners.values()][0];
    // turn.start carries no gh token (#1003).
    expect(runner?.ghTokens.get(turnId)).toBeNull();
    expect(h.github.revoked).toEqual([
      { token: expect.any(String), identity: "bot" },
    ]);
  });

  test("a turn cancelled while GitHub makes its gh token gets the token revoked, and never starts", async () => {
    const { alice, threadId } = await sharedThread("creator");
    let release = () => {};
    h.github.hold = new Promise((resolve) => {
      release = resolve;
    });
    const host = await connectHost(h, "host-1");
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "x",
    });
    await until(async () => h.github.holding === 1);
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    release();
    await until(async () => h.github.revoked.length === 1);
    const ghToken = h.github.scoped.find((s) => s.permission === "gh")?.token;
    expect(h.github.revoked).toEqual([
      { token: ghToken as string, identity: "creator" },
    ]);
    expect(
      await h.db.query(
        "SELECT 1 FROM turn_tokens WHERE gh_token_sealed IS NOT NULL",
      ),
    ).toEqual([]);
    await h.app.services.turns.idle();
    for (const runner of host.runners.values()) {
      expect(runner.starts.has(turnId)).toBe(false);
    }
  });

  test("a turn cancelled on a warm husk while GitHub makes its gh token never starts, and the token is revoked", async () => {
    const { alice, threadId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const first = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: first,
      text: "x",
    });
    await until(async () => host.runners.size === 1);
    const runner = [...host.runners.values()][0] as FakeAgentRunner;
    await until(async () => runner.running.has(first));
    let release = () => {};
    h.github.hold = new Promise((resolve) => {
      release = resolve;
    });
    runner.finishTurns();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    // The husk's channel is open from the first turn.
    const second = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: second,
      text: "y",
    });
    await until(async () => h.github.holding === 1);
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${second}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "cancelled",
    );
    release();
    await until(async () => h.github.revoked.length === 2);
    await h.app.services.turns.idle();
    expect(runner.starts.has(second)).toBe(false);
    expect((await turns(alice, threadId))[1].status).toBe("cancelled");
    const ghToken = h.github.scoped.filter((s) => s.permission === "gh")[1]
      ?.token;
    expect(h.github.revoked[1]).toEqual({
      token: ghToken as string,
      identity: "creator",
    });
  });

  test("a gh token can write issues and pull requests, and only read code", () => {
    expect(repoPermissions("gh")).toEqual({
      contents: "read",
      issues: "write",
      pull_requests: "write",
    });
  });

  test("if GitHub refuses the gh token, the turn runs without one, and git still gets tokens", async () => {
    const { alice, threadId } = await sharedThread("creator");
    h.github.refuse.add("gh");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "x",
    });
    await until(async () => host.runners.size === 1);
    const [huskId] = [...host.runners.keys()];
    const runner = host.runnerFor(huskId as string);
    await until(async () => runner.running.has(turnId));
    expect(runner.ghTokens.get(turnId)).toBeNull();
    expect(
      await host.agent.requestGithubToken(huskId as string, {
        repo: REPO,
        permission: "write",
      }),
    ).toMatchObject({ ok: true, kind: "github" });
    runner.finishTurns();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect(h.github.revoked).toEqual([]);
  });

  test("a project needs a repo the user's connection reaches", async () => {
    const alice = await activeUser(h, "alice");
    const none = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    expect(none.body.error.code).toBe("github-not-connected");
    await connectGithub(alice, "alice-gh");
    const far = await alice.client.req("POST", "/api/projects", {
      repo: "someone/else",
    });
    expect(far.body.error.code).toBe("repo-not-reachable");
  });

  test("the server reads the base branch's rules on create and on request, and says when it cannot (#43)", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    await connectGithub(alice, "alice-gh");
    const created = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    expect(created.status).toBe(201);
    expect(created.body.branchRules).toEqual({
      status: "read",
      forcePushBlocked: true,
      deletionBlocked: true,
      forcePushBypass: [],
      deletionBypass: [],
      fullCheck: true,
    });
    const id = created.body.project.id as string;
    const rules = async () =>
      (await alice.client.req("GET", `/api/projects/${id}/branch-rules`)).body
        .branchRules;
    h.github.rules.set(REPO, [
      { type: "deletion", rulesetId: 1 },
      { type: "pull_request", rulesetId: 1 },
    ]);
    expect(await rules()).toMatchObject({
      status: "read",
      forcePushBlocked: false,
      deletionBlocked: true,
    });
    h.github.rules.set(REPO, [{ type: "non_fast_forward", rulesetId: 1 }]);
    expect(await rules()).toMatchObject({
      status: "read",
      forcePushBlocked: true,
      deletionBlocked: false,
    });
    h.github.rules.set(REPO, []);
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: false,
      deletionBlocked: false,
      forcePushBypass: [],
      deletionBypass: [],
      fullCheck: true,
    });
    // A read that fails is unknown, never "unprotected".
    h.github.rules.set(REPO, new Error("GitHub GET /repos returned 403"));
    expect(await rules()).toEqual({ status: "unknown" });
    // Only the owner can read them.
    expect(
      (await bob.client.req("GET", `/api/projects/${id}/branch-rules`)).status,
    ).toBe(404);
  });

  test("the branch check reads classic protection and ruleset bypass lists (#295)", async () => {
    const alice = await activeUser(h, "alice");
    await connectGithub(alice, "alice-gh");
    const created = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    const id = created.body.project.id as string;
    const rules = async () =>
      (await alice.client.req("GET", `/api/projects/${id}/branch-rules`)).body
        .branchRules;
    const both = [
      { type: "deletion", rulesetId: 7 },
      { type: "non_fast_forward", rulesetId: 7 },
    ];
    const classic = (enforceAdmins: boolean) => ({
      allowForcePushes: false,
      allowDeletions: false,
      enforceAdmins,
    });

    // Classic protection only, with enforce_admins: blocked for everyone.
    h.github.rules.set(REPO, []);
    h.github.classic.set(REPO, classic(true));
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: true,
      deletionBlocked: true,
      forcePushBypass: [],
      deletionBypass: [],
      fullCheck: true,
    });

    // Classic protection without enforce_admins: admins can bypass it.
    h.github.classic.set(REPO, {
      ...classic(false),
      allowDeletions: true,
    });
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: false,
      deletionBlocked: false,
      forcePushBypass: ["classic"],
      deletionBypass: [],
      fullCheck: true,
    });

    // A ruleset with a bypass actor, and no classic protection.
    h.github.classic.set(REPO, null);
    h.github.rules.set(REPO, both);
    h.github.bypass.set(7, true);
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: false,
      deletionBlocked: false,
      forcePushBypass: ["ruleset"],
      deletionBypass: ["ruleset"],
      fullCheck: true,
    });

    // A ruleset with no bypass actor.
    h.github.bypass.set(7, false);
    expect(await rules()).toMatchObject({
      forcePushBlocked: true,
      deletionBlocked: true,
      fullCheck: true,
    });

    // Both: a ruleset with a bypass actor, and classic protection. Only
    // classic protection that applies to admins blocks for everyone.
    h.github.bypass.set(7, true);
    h.github.classic.set(REPO, classic(false));
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: false,
      deletionBlocked: false,
      forcePushBypass: ["ruleset", "classic"],
      deletionBypass: ["ruleset", "classic"],
      fullCheck: true,
    });
    h.github.classic.set(REPO, classic(true));
    expect(await rules()).toMatchObject({
      forcePushBlocked: true,
      deletionBlocked: true,
      fullCheck: true,
    });

    // 403 on classic protection and the ruleset: the ruleset-only result,
    // with fullCheck false. A bypass that GitHub may have is not seen.
    const forbidden = new Error("GitHub POST /access_tokens returned 403");
    h.github.classic.set(REPO, forbidden);
    h.github.bypass.set(7, forbidden);
    expect(await rules()).toEqual({
      status: "read",
      forcePushBlocked: true,
      deletionBlocked: true,
      forcePushBypass: [],
      deletionBypass: [],
      fullCheck: false,
    });
    // With no ruleset rules, a 403 is not "unprotected" for sure: the
    // result says that the full check did not run.
    h.github.rules.set(REPO, []);
    expect(await rules()).toMatchObject({
      forcePushBlocked: false,
      deletionBlocked: false,
      fullCheck: false,
    });
  });

  test("the OAuth state works one time and only for its session", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const start = await alice.client.req("POST", "/api/github/connect", {});
    const state = new URL(start.body.url).searchParams.get("state");
    const stolen = await bob.client.req(
      "GET",
      `/api/github/callback?code=bob-x&state=${state}`,
    );
    expect(stolen.headers.get("location")).toBe(
      "/settings/github?error=csrf-invalid",
    );
    const ok = await alice.client.req(
      "GET",
      `/api/github/callback?code=alice-x&state=${state}`,
    );
    expect(ok.headers.get("location")).toBe("/settings/github?connected=1");
    const replay = await alice.client.req(
      "GET",
      `/api/github/callback?code=alice-y&state=${state}`,
    );
    expect(replay.headers.get("location")).toBe(
      "/settings/github?error=csrf-invalid",
    );
  });
});

describe("husk git tokens (#43)", () => {
  /** A thread with a running turn on host-1, and its husk. */
  async function runningTurn(identity: "creator" | "bot" = "creator") {
    const shared = await sharedThread(identity);
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await shared.alice.client.req(
      "POST",
      `/api/threads/${shared.threadId}/messages`,
      { turnId, text: "Push it" },
    );
    await until(
      async () =>
        (await turns(shared.alice, shared.threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const write = async () => {
      const reply = await host.agent.requestGithubToken(huskId as string, {
        repo: REPO,
        permission: "write",
      });
      if (!reply.ok || reply.kind !== "github") throw new Error("no token");
      return reply.token;
    };
    return { ...shared, host, turnId, huskId: huskId as string, write };
  }

  const storedTokens = () => h.db.query("SELECT * FROM husk_git_tokens");
  /** Revoked tokens that are not a turn's gh token (creator identity). */
  const gitRevoked = () =>
    h.github.revoked.filter(
      (r) =>
        !h.github.scoped.some(
          (s) => s.permission === "gh" && s.token === r.token,
        ),
    );
  /** The `read` token the spawn's clone asked for (#64), the husk's first git token. */
  const cloneToken = () => gitScoped()[0]?.token as string;
  /** Checks that the revoked git tokens are the clone token and `tokens`, in any order. */
  const expectRevoked = (...tokens: string[]) => {
    const all = [cloneToken(), ...tokens];
    expect(gitRevoked()).toHaveLength(all.length);
    expect(gitRevoked()).toEqual(
      expect.arrayContaining(
        all.map((token) => ({ token, identity: "creator" })),
      ),
    );
  };

  test("later git commands in a husk reuse one sealed token for each permission", async () => {
    const { huskId, host, write } = await runningTurn();
    const first = await write();
    expect(await write()).toBe(first);
    const read = await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "read",
    });
    if (!read.ok || read.kind !== "github") throw new Error("no token");
    expect(read.token).not.toBe(first);
    // A read reuses the spawn's clone token.
    expect(read.token).toBe(cloneToken());
    expect(gitScoped().map((s) => s.permission)).toEqual(["read", "write"]);
    // Sealed: Postgres never holds the token itself.
    const stored = JSON.stringify(await storedTokens());
    expect(stored).not.toContain(first);
    expect(stored).not.toContain(read.token);
    expect(h.github.revoked).toEqual([]);
  });

  test("a token near its expiry is replaced on the next request, and the old one is revoked", async () => {
    const { write } = await runningTurn("bot");
    const first = await write();
    // 6 minutes before the 1 hour expiry: still reused.
    h.advance(54 * 60 * 1000);
    expect(await write()).toBe(first);
    // 4 minutes before it: a new token, and the old one is revoked.
    h.advance(2 * 60 * 1000);
    const second = await write();
    expect(second).not.toBe(first);
    await until(() => h.github.revoked.length === 1);
    expect(h.github.revoked).toEqual([{ token: first, identity: "bot" }]);
    expect(await write()).toBe(second);
    // A token that has already expired needs no revoke.
    h.advance(61 * 60 * 1000);
    const third = await write();
    expect(third).not.toBe(second);
    expect(h.github.revoked).toHaveLength(1);
    expect(
      h.github.minted.filter((m) => m.permission === "write"),
    ).toHaveLength(3);
  });

  for (const state of ["paused", "stopped", "failed", "deleted"] as const) {
    test(`a ${state} husk's git tokens are revoked at once`, async () => {
      const { huskId, write } = await runningTurn();
      const token = await write();
      await h.app.services.turns.huskState("host-1", {
        type: "husk.state",
        huskId,
        state,
        at: new Date(h.clock.t).toISOString(),
      });
      expectRevoked(token);
      expect(await storedTokens()).toEqual([]);
    });
  }

  test("a running husk keeps its token after its turn ends, and the relay still refuses it", async () => {
    const { alice, threadId, turnId, huskId, host, write } =
      await runningTurn();
    await write();
    // The runner must have the turn, or it ignores the turn.stop of the
    // cancel (#895).
    await untilRunnerHas(host, huskId, turnId);
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    expect(
      await host.agent.requestGithubToken(huskId, {
        repo: REPO,
        permission: "write",
      }),
    ).toMatchObject({ ok: false, error: { code: "no-active-turn" } });
    // The turn's end revokes its gh token, not the husk's git token.
    expect(gitRevoked()).toEqual([]);
    // The clone's read token and the write token.
    expect(await storedTokens()).toHaveLength(2);
  });

  test("a thread delete revokes its husk's git tokens before the host answers", async () => {
    const { alice, threadId, write } = await runningTurn();
    const token = await write();
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    expectRevoked(token);
    expect(await storedTokens()).toEqual([]);
  });

  test("a failed spawn revokes the read token that its clone used", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      host: {
        autoComplete: false,
        fail: (job) =>
          job.kind === "spawn"
            ? { code: "internal", message: "test spawn failed" }
            : undefined,
      },
    });
    await readyTemplate(h, projectId, "host-1");
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Clone it",
    });
    await until(() => host.agent.runningJobIds.length === 1);
    const [husk] = await h.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE thread_id = $1",
      [threadId],
    );
    const read = await host.agent.requestGithubToken(husk?.id as string, {
      repo: REPO,
      permission: "read",
    });
    if (!read.ok || read.kind !== "github") throw new Error("no token");
    host.agent.completeJobs();
    await until(() => gitRevoked().length === 1);
    expect(gitRevoked()).toEqual([{ token: read.token, identity: "creator" }]);
    expect(await storedTokens()).toEqual([]);
  });

  test("a token that GitHub mints while the husk pauses is revoked and not given out", async () => {
    const { huskId, host } = await runningTurn();
    let release = () => {};
    h.github.hold = new Promise((resolve) => {
      release = resolve;
    });
    h.github.holdKinds = new Set(["write"]);
    const reply = host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "write",
    });
    await until(() => h.github.holding === 1);
    const paused = h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId,
      state: "paused",
      at: new Date(h.clock.t).toISOString(),
    });
    // GitHub must answer after the pause is in the database. Else the
    // token is saved first, then revoked by the pause (#412).
    await until(
      async () =>
        (
          await h.db.query<{ state: string }>(
            "SELECT state FROM husks WHERE id = $1",
            [huskId],
          )
        )[0]?.state === "paused",
    );
    release();
    const [answer] = await Promise.all([reply, paused]);
    expect(answer).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    const minted = gitScoped().at(-1)?.token as string;
    expectRevoked(minted);
    expect(await storedTokens()).toEqual([]);
  });

  test("a pause waits for a mint that saved its token, then revokes that token (#418)", async () => {
    const { huskId, host } = await runningTurn();
    // Hold the write mint inside the git lock, after its INSERT saved the
    // token, and see when the pause's UPDATE and DELETE run.
    const query = h.db.query.bind(h.db);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted = () => {};
    const saved = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let updated = () => {};
    const pauseUpdated = new Promise<void>((resolve) => {
      updated = resolve;
    });
    let deletes = 0;
    h.db.query = async <T>(text: string, params?: unknown[]) => {
      // The pause's DELETE; a mint's DELETE of stale rows (#765) has more.
      if (
        text.startsWith(
          "DELETE FROM husk_git_tokens WHERE husk_id = $1 RETURNING",
        )
      ) {
        deletes++;
      }
      const rows = await query<T>(text, params);
      if (
        text.startsWith("INSERT INTO husk_git_tokens") &&
        params?.[1] === "write"
      ) {
        inserted();
        await held;
      }
      if (text.includes("UPDATE husks SET state") && params?.[1] === "paused") {
        updated();
      }
      return rows;
    };
    const reply = host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "write",
    });
    await saved;
    const paused = h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId,
      state: "paused",
      at: new Date(h.clock.t).toISOString(),
    });
    await pauseUpdated;
    // From its UPDATE to its DELETE, the pause runs only microtasks. So
    // after one macrotask, the pause waits on the lock or has sent its
    // DELETE.
    await new Promise((resolve) => setImmediate(resolve));
    expect(deletes).toBe(0);
    release();
    const [answer] = await Promise.all([reply, paused]);
    if (!answer.ok || answer.kind !== "github") throw new Error("no token");
    expect(deletes).toBe(1);
    expectRevoked(answer.token);
    expect(await storedTokens()).toEqual([]);
  });

  // PGlite has one connection, so no second transaction can hold a row
  // while the mint's INSERT runs. The server-postgres check runs this test.
  test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
    "a pause during the mint's INSERT statement still revokes the token, on Postgres (#418)",
    async () => {
      const { huskId, host } = await runningTurn();
      // A second connection holds an uncommitted row with the mint's key.
      // The mint's INSERT then waits inside its one statement, after its
      // EXISTS saw the husk as running.
      let rollback = () => {};
      const rolledBack = new Promise<void>((resolve) => {
        rollback = resolve;
      });
      let blocking = () => {};
      const blocked = new Promise<void>((resolve) => {
        blocking = resolve;
      });
      const blocker = h.db
        .transaction(async (tx) => {
          await tx.query(
            `INSERT INTO husk_git_tokens (husk_id, permission, token_sealed, identity, login, repo, expires_at, user_id)
             SELECT $1, 'write', 'blocker', 'creator', 'blocker', $2, $3, t.creator_user_id
             FROM husks h JOIN threads t ON t.id = h.thread_id WHERE h.id = $1`,
            [huskId, REPO, new Date(h.clock.t + 3_600_000)],
          );
          blocking();
          await rolledBack;
          throw new Error("roll back the blocker");
        })
        .catch(() => {});
      await blocked;
      // See when the pause's UPDATE returns, and wait for any DELETE it sends.
      const query = h.db.query.bind(h.db);
      const deletes: Promise<unknown>[] = [];
      let updated = () => {};
      const pauseUpdated = new Promise<void>((resolve) => {
        updated = resolve;
      });
      h.db.query = <T>(text: string, params?: unknown[]) => {
        const rows = query<T>(text, params);
        if (text.startsWith("DELETE FROM husk_git_tokens")) deletes.push(rows);
        if (
          text.includes("UPDATE husks SET state") &&
          params?.[1] === "paused"
        ) {
          void rows.then(updated);
        }
        return rows;
      };
      const reply = host.agent.requestGithubToken(huskId, {
        repo: REPO,
        permission: "write",
      });
      await until(
        async () =>
          (
            await h.db.query(
              `SELECT 1 FROM pg_stat_activity
               WHERE application_name = current_setting('application_name')
                 AND wait_event_type = 'Lock'
                 AND query LIKE 'INSERT INTO husk_git_tokens%'`,
            )
          ).length === 1,
      );
      const paused = h.app.services.turns.huskState("host-1", {
        type: "husk.state",
        huskId,
        state: "paused",
        at: new Date(h.clock.t).toISOString(),
      });
      await pauseUpdated;
      // From its UPDATE to its DELETE, the pause runs only microtasks. So
      // after one macrotask, the pause waits on the lock or has sent its
      // DELETE. Let that DELETE finish before the mint's INSERT can.
      await new Promise((resolve) => setImmediate(resolve));
      await Promise.all(deletes);
      rollback();
      await blocker;
      const [answer] = await Promise.all([reply, paused]);
      if (!answer.ok || answer.kind !== "github") throw new Error("no token");
      expect(await storedTokens()).toEqual([]);
      expectRevoked(answer.token);
    },
  );
});

describe("turn tokens are wiped on every way a turn ends", () => {
  /** Starts a turn that keeps running, and returns its token. */
  async function runningTurn() {
    const shared = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await shared.alice.client.req(
      "POST",
      `/api/threads/${shared.threadId}/messages`,
      {
        turnId,
        text: "Long task",
      },
    );
    await until(
      async () =>
        (await turns(shared.alice, shared.threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    return {
      ...shared,
      host,
      turnId,
      huskId: huskId as string,
      token: reply.token,
    };
  }

  /** The turn ended, its token is wiped and revoked, and the proxy refuses it. */
  async function expectWiped(turnId: string, token: string) {
    const [row] = await h.db.query(
      "SELECT token_sealed, revoked_at FROM turn_tokens WHERE turn_id = $1",
      [turnId],
    );
    expect(row?.token_sealed).toBeNull();
    expect(row?.revoked_at).not.toBeNull();
    expect((await h.app.modelProxyStore.findTurnToken(token))?.revoked).toBe(
      true,
    );
    expect(await h.app.services.turns.lookupToken(token)).toBeUndefined();
  }

  for (const state of ["failed", "stopped"] as const) {
    test(`a ${state} husk report ends the turn, and the thread can go on`, async () => {
      const { alice, threadId, turnId, huskId, token, host } =
        await runningTurn();
      await h.app.services.turns.huskState("host-1", {
        type: "husk.state",
        huskId,
        state,
        at: new Date().toISOString(),
        ...(state === "failed" ? { reason: "disk full" } : {}),
      });
      const [turn] = await turns(alice, threadId);
      expect(turn.status).toBe("failed");
      await expectWiped(turnId, token);
      if (state === "failed") {
        expect(turn.reason).toContain("disk full");
        // The thread is not stuck: the next turn runs in a new husk.
        await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
          turnId: crypto.randomUUID(),
          text: "Again",
        });
        await until(
          async () => (await turns(alice, threadId))[1]?.status === "running",
        );
        expect(host.agent.husks.size).toBe(2);
      }
    });
  }

  test("deleting a thread while its host is away ends the turn", async () => {
    const { alice, threadId, turnId, token, host } = await runningTurn();
    // A second turn waits in the queue behind the running one.
    const queued = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: queued,
      text: "Next",
    });
    host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    const [row] = await h.db.query(
      "SELECT status, reason FROM turns WHERE id = $1",
      [turnId],
    );
    expect(row?.status).toBe("failed");
    // Each turn has one stored turn.ended when the delete answers.
    const ended = await h.db.query<{ event: { turnId: string } }>(
      "SELECT event FROM turn_events WHERE thread_id = $1 AND event->>'type' = 'turn.ended'",
      [threadId],
    );
    expect(ended.find((r) => r.event.turnId === queued)?.event).toMatchObject({
      outcome: { status: "cancelled" },
    });
    expect(ended.find((r) => r.event.turnId === turnId)?.event).toMatchObject({
      outcome: { status: "failed", reason: row?.reason },
    });
    expect(ended).toHaveLength(2);
    await expectWiped(turnId, token);
  });

  test("a cancel or a rejected credential with the channel closed ends the turn here", async () => {
    const first = await runningTurn();
    first.host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    await first.alice.client.req(
      "POST",
      `/api/threads/${first.threadId}/turns/${first.turnId}/cancel`,
      {},
    );
    expect((await turns(first.alice, first.threadId))[0].status).toBe(
      "cancelled",
    );
    await expectWiped(first.turnId, first.token);

    // A second turn, failed for its credential while the channel is closed.
    await first.host.connect();
    const next = crypto.randomUUID();
    await first.alice.client.req(
      "POST",
      `/api/threads/${first.threadId}/messages`,
      {
        turnId: next,
        text: "Again",
      },
    );
    await until(
      async () =>
        (await turns(first.alice, first.threadId))[1]?.status === "running",
    );
    const reply = await first.host.agent.requestTurnToken(first.huskId);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    first.host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    await h.app.services.turns.failForCredential(next, "Credential rejected.");
    expect((await turns(first.alice, first.threadId))[1].status).toBe("failed");
    await expectWiped(next, reply.token);
  });

  test("the sweep wipes tokens that have expired", async () => {
    const { turnId, token } = await runningTurn();
    const sealed = async () =>
      (
        await h.db.query(
          "SELECT token_sealed, gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
          [turnId],
        )
      )[0];
    await until(async () => (await sealed())?.gh_token_sealed !== null);
    expect(await h.app.services.turns.sweepExpiredTokens()).toBe(0);
    h.advance(12 * 3_600_000 + 1000);
    expect(await h.app.services.turns.sweepExpiredTokens()).toBe(1);
    expect(await sealed()).toEqual({
      token_sealed: null,
      gh_token_sealed: null,
    });
    expect((await h.app.modelProxyStore.findTurnToken(token))?.revoked).toBe(
      true,
    );
  });
});

describe("access", () => {
  test("a user cannot read or change another user's thread, project, or credential", async () => {
    const { alice, projectId, threadId } = await sharedThread();
    const eve = await activeUser(h, "eve");
    const denied: [string, string, unknown?][] = [
      ["GET", `/api/threads/${threadId}`],
      ["GET", `/api/threads/${threadId}/turns`],
      ["GET", `/api/threads/${threadId}/events`],
      ["PATCH", `/api/threads/${threadId}`, { title: "mine" }],
      ["DELETE", `/api/threads/${threadId}`],
      ["POST", `/api/threads/${threadId}/members`, { username: "eve" }],
      [
        "POST",
        `/api/threads/${threadId}/messages`,
        { turnId: crypto.randomUUID(), text: "hi" },
      ],
      ["GET", `/api/projects/${projectId}`],
      ["PATCH", `/api/projects/${projectId}`, { baseBranch: "x" }],
      ["DELETE", `/api/projects/${projectId}`],
      ["POST", "/api/threads", { projectId }],
    ];
    await eve.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-eveeveeve",
    });
    for (const [method, path, payload] of denied) {
      const reply = await eve.client.req(method, path, payload);
      expect([method, path, reply.status]).toEqual([method, path, 404]);
    }
    expect((await eve.client.req("GET", "/api/threads")).body.threads).toEqual(
      [],
    );
    expect(
      (await eve.client.req("GET", "/api/projects")).body.projects,
    ).toEqual([]);
    // Each user sees only their own credential, and only its last 4 characters.
    const mine = await eve.client.req("GET", "/api/me/anthropic-credential");
    expect(mine.body.credential.last4).toBe("eeve");
    const alices = await alice.client.req(
      "GET",
      "/api/me/anthropic-credential",
    );
    expect(alices.body.credential).toEqual({
      kind: "api-key",
      last4: "0001",
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(alices.body)).not.toContain("alicesecret");
    const sealed = JSON.stringify(
      await h.db.query("SELECT * FROM anthropic_credentials"),
    );
    expect(sealed).not.toContain("alicesecret");
    // A stream for another user's thread does not open.
    const refused = await fetch(`${h.base}/api/threads/${threadId}/stream`, {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${eve.client.session}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    expect(refused.status).toBe(404);
  });

  test("a member who is not the creator cannot share, rename, or delete; a removed member loses access", async () => {
    const { alice, bob, threadId } = await sharedThread();
    await activeUser(h, "carol");
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(200);
    expect(
      (
        await bob.client.req("POST", `/api/threads/${threadId}/members`, {
          username: "carol",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await bob.client.req("PATCH", `/api/threads/${threadId}`, {
          title: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (await bob.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(403);
    expect(
      (
        await bob.client.req(
          "DELETE",
          `/api/threads/${threadId}/members/${alice.id}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.client.req(
          "DELETE",
          `/api/threads/${threadId}/members/${bob.id}`,
        )
      ).status,
    ).toBe(204);
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(404);
    const audit = await h.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE action LIKE 'thread.%'",
    );
    expect(audit.map((a) => a.action)).toEqual([
      "thread.member-added",
      "thread.member-removed",
    ]);
  });

  test("the thread stream checks Origin and the session before it opens", async () => {
    const { alice, threadId } = await sharedThread();
    const upgrade = {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    const url = `${h.base}/api/threads/${threadId}/stream`;
    const badOrigin = await fetch(url, {
      headers: {
        ...upgrade,
        origin: "https://evil.example",
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    });
    expect(badOrigin.status).toBe(403);
    const noSession = await fetch(url, {
      headers: { ...upgrade, origin: WEB_ORIGIN },
    });
    expect(noSession.status).toBe(401);
  });

  test("the thread stream needs an active session, not one waiting for a second factor", async () => {
    const { threadId } = await sharedThread();
    const half = new Client(h);
    await half.req("GET", "/api/auth/csrf");
    const login = await half.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    expect(login.body.stage).toBe("second-factor");
    const refused = await fetch(`${h.base}/api/threads/${threadId}/stream`, {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${half.session}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    expect(refused.status).toBe(401);
  });

  test("an open stream closes when its session is revoked", async () => {
    const { alice, threadId } = await sharedThread();
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (event) => resolve(event.code);
    });
    await alice.client.req("POST", "/api/auth/logout", {});
    expect(await closed).toBe(4401);
  });

  /** Opens the stream as alice and returns the close code and every frame received. */
  async function openStream(alice: ActiveUser, threadId: string) {
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const frames: string[] = [];
    ws.onmessage = (m) => frames.push(String(m.data));
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (event) => resolve(event.code);
    });
    return { closed, frames };
  }

  test("the thread stream closes with 1011 and stops watching when touch fails", async () => {
    const { alice, threadId } = await sharedThread();
    h.app.services.turns.husks.touch = async () => {
      throw new Error("touch broke: secret-detail");
    };
    const { closed, frames } = await openStream(alice, threadId);
    expect(await closed).toBe(1011);
    expect(h.app.services.events.watched()).toEqual([]);
    expect(frames).toEqual([]);
    const logged = h.lines.filter((l) =>
      l.includes("thread stream open failed"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("touch broke");
  });

  test("the thread stream closes with 1011 and stops watching when storedEvents fails", async () => {
    const { alice, threadId } = await sharedThread();
    const query = h.db.query.bind(h.db);
    h.db.query = ((text: string, params?: unknown[]) =>
      text.includes("FROM turn_events")
        ? Promise.reject(new Error("events broke: secret-detail"))
        : query(text, params)) as typeof h.db.query;
    const { closed, frames } = await openStream(alice, threadId);
    expect(await closed).toBe(1011);
    expect(h.app.services.events.watched()).toEqual([]);
    expect(frames).toEqual([]);
    const logged = h.lines.filter((l) =>
      l.includes("thread stream open failed"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("events broke");
  });

  test("a live agent event that the replay already sent is not sent again (#559)", async () => {
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1");
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Go",
    });
    let stored: { seq: number; event: AgentEvent }[] = [];
    await until(async () => {
      stored = (
        await alice.client.req("GET", `/api/threads/${threadId}/events`)
      ).body.events;
      return stored.at(-1)?.event.type === "turn.ended";
    });
    const { frames } = await openStream(alice, threadId);
    // The services frame comes after the replay.
    await until(() => frames.some((f) => JSON.parse(f).type === "services"));
    // An end path publishes its turn.ended after the commit, so the publish
    // can come after a replay that read the event (#559).
    const ended = stored.at(-1) as { seq: number; event: AgentEvent };
    h.app.services.events.publish(threadId, { type: "agent-event", ...ended });
    // A new event still comes live.
    const next = { seq: ended.seq + 1, event: ended.event };
    h.app.services.events.publish(threadId, { type: "agent-event", ...next });
    await until(() => frames.some((f) => JSON.parse(f).seq === next.seq));
    const seqs = frames
      .map((f) => JSON.parse(f))
      .filter((m) => m.type === "agent-event")
      .map((m) => m.seq);
    expect(seqs).toEqual([...stored.map((e) => e.seq), next.seq]);
  });
});

describe("listeners", () => {
  test("host and model proxy routes live only on the husk listener", async () => {
    const onWeb = await fetch(`${h.base}/hosts/connect`);
    expect(onWeb.status).toBe(404);
    expect(
      (await fetch(`${h.base}/model-proxy/v1/messages`, { method: "POST" }))
        .status,
    ).toBe(404);
    expect((await fetch(`${h.huskBase}/api/session`)).status).toBe(404);
    expect((await fetch(`${h.huskBase}/api/auth/csrf`)).status).toBe(404);
  });

  test("a host needs its token and may not send an Origin header", async () => {
    const url = `${h.huskBase}/hosts/connect`;
    expect((await fetch(url)).status).toBe(401);
    expect(
      (await fetch(url, { headers: { authorization: "Bearer hdh_wrong" } }))
        .status,
    ).toBe(401);
    const host = await connectHost(h, "host-1");
    expect(host.reply.type).toBe("register.accepted");
    const withOrigin = await fetch(url, {
      headers: { authorization: `Bearer ${host.token}`, origin: WEB_ORIGIN },
    });
    expect(withOrigin.status).toBe(403);
  });

  test("a host token works only for its own host ID", async () => {
    const host = await connectHost(h, "host-1");
    const { FakeHostAgent } = await import("@holographic-donkey/protocol");
    const impostor = new FakeHostAgent({ hostId: "host-2" });
    const reply = await impostor.connect(await hostSocket(h, host.token));
    expect(reply).toMatchObject({
      type: "register.rejected",
      reason: "unknown-host",
    });
  });
});

describe("logs", () => {
  test("never contain passwords, session IDs, tokens, credentials, or secrets from URLs", async () => {
    const { alice, threadId } = await sharedThread();
    const admin = await activeUser(h, "admin", { admin: true });
    const invite = await admin.client.req("POST", "/api/admin/invites", {});
    const inviteToken = invite.body.invite.url.split("/invite/")[1];
    const guest = new Client(h);
    await guest.req("GET", "/api/auth/csrf");
    await guest.req("GET", `/api/invites/${inviteToken}`);
    await guest.req("POST", `/api/invites/${inviteToken}/accept`, {
      username: "carol",
      displayName: "Carol",
      password: "carols very long password",
    });
    await guest.req("POST", "/api/auth/login", {
      username: "alice",
      password: "a wrong password guess",
    });
    const state = await connectGithub(alice, "alice-gh");
    await alice.client.req(
      "GET",
      "/api/github/callback?code=alice-leakedcode&state=leakedstate123",
    );
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const turn = await host.agent.requestTurnToken(huskId as string);
    const gh = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "write",
    });
    // A failure that carries a token in its message is masked too.
    h.app.services.log.error("upstream failed", {
      error: new Error(`bad ${turn.ok ? turn.token : ""}`),
    });

    const secrets = [
      "correct horse battery staple 42",
      "carols very long password",
      "a wrong password guess",
      alice.client.session,
      alice.client.csrf,
      guest.csrf,
      inviteToken,
      state,
      "alice-oauthcode",
      "leakedcode",
      "leakedstate123",
      host.token,
      turn.ok ? turn.token : "",
      gh.ok && gh.kind === "github" ? gh.token : "",
      "sk-ant-api03-alicesecret0001",
      "sk-ant-api03-bobsecret00002",
    ];
    const text = h.lines.join("\n");
    expect(h.lines.length).toBeGreaterThan(20);
    for (const secret of secrets) {
      expect(secret).toBeTruthy();
      expect(text).not.toContain(secret as string);
    }
    expect(text).toContain('"route":"/api/invites/:token"');
    expect(text).toContain('"route":"/api/github/callback"');
  });
});

describe("job timeout", () => {
  test("a host that does not answer fails the turn instead of holding the thread", async () => {
    await h.close();
    h = await startServer({ jobTimeoutMs: 100 });
    const { alice, threadId, projectId } = await sharedThread();
    await connectHost(h, "host-1", { host: { autoComplete: false } });
    await readyTemplate(h, projectId, "host-1");
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Spawn never ends",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(HOST_TIMEOUT_REASON);
  });
});

describe("turn start timeout", () => {
  /**
   * A host whose runners drop `turn.start` for each turn ID in `drop`, as an
   * old runner drops a frame that it cannot parse. `once` drops it one time.
   */
  async function droppingHost(drop: Set<string>, once = false) {
    const channels: StreamChannel[] = [];
    /** Every `turn.start` the server sent, also the dropped ones. */
    const starts: { turnId: string; model: unknown; ghToken: unknown }[] = [];
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
      host: {
        onStream: (open, channel) => {
          if (open.kind !== "agent-events") return channel.close("no");
          channels.push(channel);
          host.runnerFor(open.huskId).attach(channel);
          const deliver = channel.onData;
          const lines = new LineDecoder();
          channel.onData = (data) => {
            for (const line of lines.push(data)) {
              const message = JSON.parse(line);
              if (message.type === "turn.start") starts.push(message);
              if (message.type === "turn.start" && drop.has(message.turnId)) {
                if (once) drop.delete(message.turnId);
                continue;
              }
              deliver?.(encodeLine(message));
            }
          };
        },
      },
    });
    return { host, channels, starts };
  }

  const send = (
    user: ActiveUser,
    threadId: string,
    turnId: string,
    model?: string,
  ) =>
    user.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "x",
      model,
    });

  test("a dropped turn.start fails the turn, the next turn runs, and a late turn.started changes nothing", async () => {
    await h.close();
    h = await startServer({ turnStartTimeoutMs: 200 });
    const { alice, threadId } = await sharedThread();
    const dropped = crypto.randomUUID();
    const next = crypto.randomUUID();
    const { host, channels } = await droppingHost(new Set([dropped]));
    await send(alice, threadId, dropped);
    await send(alice, threadId, next);
    await until(
      async () => (await turns(alice, threadId))[1]?.startedAt !== null,
    );
    const [first] = await turns(alice, threadId);
    expect(first).toMatchObject({
      id: dropped,
      status: "failed",
      reason: RUNNER_NO_START_REASON,
    });
    // The husk stays.
    const [huskId] = [...host.agent.husks.keys()] as string[];
    expect(host.agent.husks.get(huskId as string)).toBe("running");
    // The next turn answered in time, so it runs past the limit.
    await Bun.sleep(400);
    expect((await turns(alice, threadId))[1].status).toBe("running");
    // A late turn.started, then the next turn's end on the same channel.
    channels[0]?.write(
      encodeLine({
        type: "turn.started",
        turnId: dropped,
        threadId,
        senderUserId: alice.id,
      }),
    );
    host.runnerFor(huskId as string).finishTurns();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "completed",
    );
    expect((await turns(alice, threadId))[0]).toMatchObject({
      status: "failed",
      reason: RUNNER_NO_START_REASON,
      startedAt: null,
    });
  });

  test("turn.start sent again after a reconnect waits the full limit again", async () => {
    await h.close();
    // Longer than the 1 s reopen delay, so the resend comes before the
    // first wait ends. 6 s, not 1.5 s, so that the reopen and the resend
    // end in the first wait, and turn.started in the second, also under
    // the load of a parallel run (#1101).
    const limit = 6000;
    h = await startServer({ turnStartTimeoutMs: limit });
    const { alice, threadId } = await sharedThread();
    const turnId = crypto.randomUUID();
    const { channels, starts } = await droppingHost(new Set([turnId]));
    await send(alice, threadId, turnId, "sonnet");
    // The turn is running before the server sends turn.start, so wait on
    // the send.
    await until(() => starts.length === 1);
    // The first send was before this time, and the resend comes at least
    // 1 s later, after the reopen delay.
    const firstSent = Date.now();
    // Pumps that were queued before the send find the channel open. After
    // the close, a pump resends at once, and the reopen delay is gone (#277).
    await h.app.services.turns.idle();
    channels[0]?.close("test drop");
    await until(() => channels.length === 2);
    // After the limit from the first send, before the limit from the resend.
    await Bun.sleep(firstSent + limit + 200 - Date.now());
    expect((await turns(alice, threadId))[0].status).toBe("running");
    // The resend has the turn's model too. Neither send has the turn's gh
    // token (#1003), which stays in its row for the relay.
    const ghToken = h.github.scoped.find((s) => s.permission === "gh")?.token;
    expect(ghToken).toBeDefined();
    expect(await turnGhToken(turnId)).toBe(ghToken as string);
    expect(starts).toEqual([
      expect.objectContaining({ turnId, model: "sonnet", ghToken: null }),
      expect.objectContaining({ turnId, model: "sonnet", ghToken: null }),
    ]);
    channels[1]?.write(
      encodeLine({
        type: "turn.started",
        turnId,
        threadId,
        senderUserId: alice.id,
      }),
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.startedAt !== null,
    );
    expect((await turns(alice, threadId))[0].status).toBe("running");
  }, 30_000);

  test("a turn.started that comes as the wait ends keeps the turn running", async () => {
    await h.close();
    h = await startServer({ turnStartTimeoutMs: 200 });
    const { alice, threadId } = await sharedThread();
    const turnId = crypto.randomUUID();
    await droppingHost(new Set([turnId]));
    await send(alice, threadId, turnId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    // The next transaction is the one that would end the turn. Just before
    // it, the turn gets its turn.started, as if it came in at that time.
    const db = h.app.services.db;
    const transaction = db.transaction;
    let started = false;
    db.transaction = async (fn) => {
      db.transaction = transaction;
      await db.query("UPDATE turns SET started_at = $2 WHERE id = $1", [
        turnId,
        new Date(h.clock.t),
      ]);
      started = true;
      return transaction(fn);
    };
    await until(() => started);
    await h.app.services.turns.idle();
    expect((await turns(alice, threadId))[0]).toMatchObject({
      status: "running",
      reason: null,
    });
  });

  test("a server restart during the wait still fails the turn", async () => {
    const { alice, threadId } = await sharedThread();
    const turnId = crypto.randomUUID();
    await droppingHost(new Set([turnId]));
    await send(alice, threadId, turnId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    // The restart: the old server stops, with its 60 s timer, and a new one
    // with no memory of the turn reads the same database.
    const old = h.app.services.turns;
    old.kick = () => {};
    old.close();
    const s = h.app.services;
    const restarted = new Turns({
      db: s.db,
      box: s.box,
      hub: s.hub,
      events: s.events,
      log: s.log,
      github: s.github,
      githubConnections: githubConnections(s),
      settings: s.config.lifecycle,
      agentLimits: s.config.agentLimits,
      templates: s.templates,
      secretValues: (threadId) => s.secrets.valuesFor(threadId),
      turnStartTimeoutMs: 200,
      now: s.now,
    });
    try {
      restarted.kick(threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.status === "failed",
      );
      expect((await turns(alice, threadId))[0].reason).toBe(
        RUNNER_NO_START_REASON,
      );
    } finally {
      restarted.close();
    }
  });
});

describe("model proxy", () => {
  /** One model call from the husk, as Claude Code makes it with the turn token. */
  const call = (token: string) =>
    fetch(`${h.huskBase}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-test",
        stream: true,
        messages: [],
      }),
    });

  test("a call uses the sender's credential and is billed to the sender", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    // Browsers watching the thread get the turn's new usage.
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const streamed: {
      type: string;
      turn?: { usage: { outputTokens: number } };
    }[] = [];
    ws.onmessage = (m) => streamed.push(JSON.parse(String(m.data)));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Hi",
    });
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    const response = await call(reply.token);
    expect(response.status).toBe(200);
    await response.text();
    expect(h.anthropic.calls.at(-1)?.apiKey).toBe(
      "sk-ant-api03-bobsecret00002",
    );
    await until(
      async () => (await turns(bob, threadId))[0]?.usage.outputTokens === 11,
    );
    const [turn] = await turns(bob, threadId);
    expect(turn.usage).toEqual({
      inputTokens: 7,
      outputTokens: 11,
      cacheCreationInputTokens: 3,
      cacheReadInputTokens: 2,
    });
    expect(
      (await bob.client.req("GET", "/api/me/usage")).body.total.outputTokens,
    ).toBe(11);
    await until(() =>
      streamed.some(
        (m) => m.type === "turn" && m.turn?.usage.outputTokens === 11,
      ),
    );
    ws.close();
    expect(
      (await alice.client.req("GET", "/api/me/usage")).body.total.outputTokens,
    ).toBe(0);
    // The web listener does not serve the proxy.
    const onWeb = await fetch(`${h.base}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": reply.token },
    });
    expect(onWeb.status).toBe(404);
    // After the turn ends, the token is refused. The server sets the turn to
    // running before turn.start reaches the runner, and finishTurns() ends
    // only the turns that the runner has (#891).
    const runner = host.runnerFor(huskId as string);
    await until(() => runner.running.has(turnId));
    runner.finishTurns();
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "completed",
    );
    expect((await call(reply.token)).status).toBe(401);
  });

  test("a credential that Anthropic rejects fails the turn", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Hi",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    // The reject fails the turn with a turn.stop. The runner must have the
    // turn, or it ignores the stop (#895).
    await untilRunnerHas(host, huskId as string, turnId);
    h.anthropic.answer = "reject";
    expect((await call(reply.token)).status).toBe(401);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toContain(
      "Anthropic rejected the sender's credential",
    );
  });

  // Bun.serve closes a connection that is quiet for 10 s by default, and a
  // model stream can be quiet for longer while the model thinks (#553).
  test("the husk listener has no idle limit", () => {
    expect(h.app.husk.idleTimeout).toBe(0);
  });
});

describe("routing", () => {
  test("a wrong method gets the same 404 as an unknown path", async () => {
    const alice = await activeUser(h, "alice");
    for (const [method, path] of [
      ["PUT", "/api/threads"],
      ["DELETE", "/api/session"],
      ["POST", "/api/no-such-route"],
    ] as const) {
      const reply = await alice.client.req(method, path, {});
      expect([method, path, reply.status, reply.body.error.code]).toEqual([
        method,
        path,
        404,
        "not-found",
      ]);
    }
  });

  test("a static path cannot leave the web UI's directory, even into a sibling with the same prefix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hd-static-"));
    await Bun.write(join(dir, "dist", "index.html"), "INDEX");
    await Bun.write(join(dir, "dist", "app.js"), "APP");
    await Bun.write(join(dir, "dist-old", "x"), "SIBLING SECRET");
    await Bun.write(join(dir, "outside"), "OUTSIDE");
    await h.close();
    h = await startServer({ webDistDir: join(dir, "dist") });
    const get = async (path: string) =>
      (await fetch(`${h.base}${path}`)).text();
    expect(await get("/app.js")).toBe("APP");
    expect(await get("/threads/123")).toBe("INDEX");
    expect(await get("/..%2Fdist-old%2Fx")).toBe("INDEX");
    expect(await get("/..%2Foutside")).toBe("INDEX");
    await rm(dir, { recursive: true });
  });
});

describe("sidebar groups (#460)", () => {
  const listed = async (user: ActiveUser, threadId: string) =>
    (
      (await user.client.req("GET", "/api/threads")).body.threads as {
        id: string;
        yourTurn: boolean;
        turnQueued: boolean;
        activeTurnId: string | null;
        archivedAt: string | null;
      }[]
    ).find((t) => t.id === threadId);
  const send = (user: ActiveUser, threadId: string) =>
    user.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Go",
    });
  const husk = async (threadId: string) =>
    (
      await h.db.query<{ state: string }>(
        "SELECT state FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
        [threadId],
      )
    )[0]?.state;

  test("a queued turn with no running turn sets turnQueued, and Your turn waits for it", async () => {
    const { alice, threadId } = await sharedThread();
    expect(await listed(alice, threadId)).toMatchObject({
      yourTurn: false,
      turnQueued: false,
    });
    // No host is connected, so the turn stays queued.
    expect((await send(alice, threadId)).status).toBe(202);
    expect(await listed(alice, threadId)).toMatchObject({
      activeTurnId: null,
      turnQueued: true,
      yourTurn: false,
    });
    const view = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(view.body.thread.turnQueued).toBe(true);
    const refused = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/archive`,
      {},
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("turn-active");
  });

  test("Your turn follows each member's last seen time alone", async () => {
    const { alice, bob, threadId } = await sharedThread();
    await connectHost(h, "host-1");
    expect((await send(alice, threadId)).status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect((await listed(alice, threadId))?.yourTurn).toBe(true);
    expect((await listed(bob, threadId))?.yourTurn).toBe(true);

    h.advance(1_000);
    const seen = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/seen`,
      {},
    );
    expect(seen.status).toBe(204);
    expect((await listed(alice, threadId))?.yourTurn).toBe(false);
    expect((await listed(bob, threadId))?.yourTurn).toBe(true);

    // A turn that ends after alice's visit puts the thread back for her.
    h.advance(1_000);
    expect((await send(bob, threadId)).status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "completed",
    );
    expect((await listed(alice, threadId))?.yourTurn).toBe(true);

    // A non-member cannot mark it seen.
    const carol = await activeUser(h, "carol");
    expect(
      (await carol.client.req("POST", `/api/threads/${threadId}/seen`, {}))
        .status,
    ).toBe(404);
  });

  test("archive is refused while a turn runs, then pauses the husk for all members; a message unarchives and wakes it", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const first = await send(alice, threadId);
    expect(first.status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()];
    const runner = host.runnerFor(huskId as string);
    const refused = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/archive`,
      {},
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("turn-active");
    expect(refused.body.error.message).toContain("queued or running");
    expect((await listed(alice, threadId))?.archivedAt).toBeNull();
    expect(await husk(threadId)).toBe("running");

    // A turn is running in the database before turn.start reaches the
    // runner, so wait for the runner before it finishes the turn.
    await until(() => runner.running.has(first.body.turn.id));
    runner.finishTurns();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const archived = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/archive`,
      {},
    );
    expect(archived.status).toBe(200);
    expect(archived.body.thread.archivedAt).toBeString();
    expect((await listed(alice, threadId))?.archivedAt).toBeString();
    await until(async () => (await husk(threadId)) === "paused");

    const second = await send(alice, threadId);
    expect(second.status).toBe(202);
    expect((await listed(bob, threadId))?.archivedAt).toBeNull();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    expect(await husk(threadId)).toBe("running");
    // An earlier turn ended after bob's last visit, but a turn runs now.
    expect((await listed(bob, threadId))?.yourTurn).toBe(false);
    await until(() => runner.running.has(second.body.turn.id));
    runner.finishTurns();
  });

  test("unarchive clears the flag for all members", async () => {
    const { alice, bob, threadId } = await sharedThread();
    expect(
      (await alice.client.req("POST", `/api/threads/${threadId}/archive`, {}))
        .status,
    ).toBe(200);
    expect((await listed(bob, threadId))?.archivedAt).toBeString();
    const reply = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/unarchive`,
      {},
    );
    expect(reply.status).toBe(200);
    expect(reply.body.thread.archivedAt).toBeNull();
    expect((await listed(alice, threadId))?.archivedAt).toBeNull();
  });

  test("a non-member cannot archive or unarchive, and the flag does not change", async () => {
    const { alice, threadId } = await sharedThread();
    const carol = await activeUser(h, "carol");
    const archive = (user: ActiveUser) =>
      user.client.req("POST", `/api/threads/${threadId}/archive`, {});
    const unarchive = (user: ActiveUser) =>
      user.client.req("POST", `/api/threads/${threadId}/unarchive`, {});

    expect((await archive(carol)).status).toBe(404);
    expect((await listed(alice, threadId))?.archivedAt).toBeNull();

    expect((await archive(alice)).status).toBe(200);
    const archivedAt = (await listed(alice, threadId))?.archivedAt;
    expect(archivedAt).toBeString();
    expect((await unarchive(carol)).status).toBe(404);
    expect((await listed(alice, threadId))?.archivedAt).toBe(archivedAt);
  });
});

describe("the kind of the husk's host (#56 D8, #758)", () => {
  /** Runs one turn, so that the thread has a husk on host-1, and reads it. */
  async function huskKind(alice: ActiveUser, threadId: string) {
    const sent = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Go" },
    );
    expect(sent.status).toBe(202);
    let thread: Thread | undefined;
    await until(async () => {
      const got = await alice.client.req("GET", `/api/threads/${threadId}`);
      thread = ThreadSchema.parse(got.body.thread);
      return thread.husk !== null;
    });
    return thread?.husk?.kind;
  }

  for (const kind of ["vm", "container"] as const) {
    test(`a husk on a ${kind} host shows kind ${kind}`, async () => {
      const { alice, bob, threadId } = await sharedThread();
      await connectHost(h, "host-1", { host: { instanceKind: kind } });
      expect(await huskKind(alice, threadId)).toBe(kind);
      // The thread list, read by another member, shows it too.
      const list = await bob.client.req("GET", "/api/threads");
      const listed = (list.body.threads as Thread[]).find(
        (t) => t.id === threadId,
      );
      expect(ThreadSchema.parse(listed).husk?.kind).toBe(kind);
    });
  }

  test("each register sets the host's kind, and the thread view follows it", async () => {
    const { alice, threadId } = await sharedThread();
    const vm = await connectHost(h, "host-1");
    expect(await huskKind(alice, threadId)).toBe("vm");
    // The same host comes back as a container host, as after hd-setup
    // changed its kind (#56 D9).
    const container = new FakeHostAgent({
      hostId: "host-1",
      instanceKind: "container",
    });
    await container.connect(await hostSocket(h, vm.token));
    const kindNow = async () =>
      ThreadSchema.parse(
        (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread,
      ).husk?.kind;
    await until(async () => (await kindNow()) === "container");
    const [row] = await h.db.query(
      "SELECT instance_kind FROM hosts WHERE id = 'host-1'",
    );
    expect(row?.instance_kind).toBe("container");
  });
});

describe("API shapes (#38)", () => {
  test("thread, turn, and stream frame responses parse with the shared strict schemas", async () => {
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1");
    await h.db.query(
      "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ($1, $2, $3, $4)",
      [
        threadId,
        "A notice with a kind",
        "secrets-too-large",
        h.app.services.now(),
      ],
    );
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const frames: unknown[] = [];
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const sent = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Go" },
    );
    expect(sent.status).toBe(202);
    TurnSchema.parse(sent.body.turn);
    await until(() =>
      frames.some(
        (f) =>
          (f as { type: string; event?: { type: string } }).event?.type ===
          "turn.ended",
      ),
    );
    await until(() =>
      frames.some(
        (f) =>
          (f as { type: string; thread?: { husk: unknown } }).type ===
            "thread" &&
          (f as { thread: { husk: unknown } }).thread.husk !== null,
      ),
    );
    ws.close();
    // Strict: a frame with a missing or an extra field fails.
    const parsed = frames.map((f) => StreamFrameSchema.parse(f));
    const types = new Set(parsed.map((f) => f.type));
    expect([...types].sort()).toEqual([
      "agent-event",
      "services",
      "thread",
      "turn",
    ]);

    const one = await alice.client.req("GET", `/api/threads/${threadId}`);
    const thread = ThreadSchema.parse(one.body.thread);
    expect(thread.husk).not.toBeNull();
    expect(thread.notices.map((n) => n.kind)).toEqual(["secrets-too-large"]);
    expect(thread.yourTurn).toBeUndefined();
    const list = await alice.client.req("GET", "/api/threads");
    const listed = ThreadSchema.parse(list.body.threads[0]);
    expect(listed.yourTurn).toBeBoolean();
    const renamed = await alice.client.req(
      "PATCH",
      `/api/threads/${threadId}`,
      { title: "Renamed" },
    );
    ThreadSchema.parse(renamed.body.thread);
    for (const turn of await turns(alice, threadId)) TurnSchema.parse(turn);
  });

  test("the strict schemas refuse a view without one of its fields", async () => {
    const { alice, threadId } = await sharedThread();
    const thread = (await alice.client.req("GET", `/api/threads/${threadId}`))
      .body.thread;
    expect(Object.keys(thread).sort()).toEqual(
      Object.keys(ThreadSchema.shape)
        // Only the list sends yourTurn, pinned, and pinnedAt (#784).
        .filter((key) => !["yourTurn", "pinned", "pinnedAt"].includes(key))
        .sort(),
    );
    // A read of one thread has the wakes (#771). They are optional fields,
    // so a view without them still parses. A view without `harness` parses
    // as `claude-code` (#1062). A view from a server before #1135 has no
    // `url`.
    const optional = [
      "pendingWakeups",
      "threadSubscriptions",
      "harness",
      "url",
    ];
    expect(thread.pendingWakeups).toEqual([]);
    expect(thread.threadSubscriptions).toEqual([]);
    for (const key of Object.keys(thread)) {
      if (optional.includes(key)) continue;
      const { [key]: _, ...without } = thread;
      expect(ThreadSchema.safeParse(without).success).toBe(false);
    }
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Go",
    });
    const [turn] = await turns(alice, threadId);
    expect(Object.keys(turn).sort()).toEqual(
      Object.keys(TurnSchema.shape).sort(),
    );
    for (const key of Object.keys(turn)) {
      const { [key]: _, ...without } = turn;
      expect(TurnSchema.safeParse(without).success).toBe(false);
    }
  });
});
