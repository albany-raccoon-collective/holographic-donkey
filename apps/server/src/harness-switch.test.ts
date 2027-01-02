import { afterEach, describe, expect, test } from "bun:test";
import {
  CLAUDE_CODE_CAPABILITIES,
  type ClaudeCodeEvent,
  CreateProjectResponseSchema,
  harnessNeedsApiKeyMessage,
  type RunnerHarness,
  SetThreadHarnessResponseSchema,
  TRANSCRIPT_ENDPOINT,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  TranscriptPageSchema,
  TURN_START_OPTIONAL_FIELDS,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { createTestDb, type Db, MIGRATIONS, migrate } from "./db.ts";
import {
  FRESH_SESSIONS_SQL,
  HARNESS_CHANGED_KIND,
  LOST_SESSIONS_SQL,
  SEED_NOT_SUPPORTED_KIND,
  turnSeed,
} from "./harness-switch.ts";
import { callTool, type McpCaller, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// A harness switch in the control plane (#1087, #1061 part 2): the harness of
// a thread changes only between turns, the next turn is a seed turn, and the
// runner reads the transcript with the seed turn's token only.

let h: Harness;
afterEach(() => h?.close());

const SECRET = "test-token-not-real-7f3a9c";

const OPENCODE: RunnerHarness = {
  id: "opencode",
  capabilities: { ...CLAUDE_CODE_CAPABILITIES, subscriptionCredential: false },
};
const CLAUDE: RunnerHarness = {
  id: "claude-code",
  capabilities: CLAUDE_CODE_CAPABILITIES,
};

async function user(
  name: string,
  kind: "api-key" | "subscription" = "api-key",
): Promise<ActiveUser> {
  const made = await activeUser(h, name);
  const saved = await made.client.req("PUT", "/api/me/anthropic-credential", {
    kind,
    value:
      kind === "api-key"
        ? `sk-ant-api03-test-token-not-real-${name}`
        : `sk-ant-oat01-test-token-not-real-${name}`,
  });
  expect(saved.status).toBe(200);
  return made;
}

async function project(owner: ActiveUser): Promise<string> {
  const reply = await owner.client.req("POST", "/api/projects", {
    name: "Notes",
  });
  expect(reply.status).toBe(201);
  return CreateProjectResponseSchema.parse(reply.body).project.id;
}

async function thread(owner: ActiveUser, projectId: string): Promise<string> {
  const made = await owner.client.req("POST", "/api/threads", { projectId });
  expect(made.status).toBe(201);
  return made.body.thread.id as string;
}

/** The Claude Code lines of each turn: a session, and a text with the turn's text. */
function lines(start: TurnStart): ClaudeCodeEvent[] {
  return [
    {
      type: "system",
      subtype: "init",
      session_id: `session-${start.turnId}`,
      model: "claude",
    },
    {
      type: "assistant",
      message: {
        id: `msg-${start.turnId}`,
        model: "claude",
        // The last line of the prompt, after its header line.
        content: [
          { type: "text", text: `Answer to ${start.text.split("\n").at(-1)}` },
        ],
      },
      parent_tool_use_id: null,
    },
  ];
}

async function host(
  options: {
    autoComplete?: boolean;
    turnStartFields?: readonly string[];
    events?: (start: TurnStart) => ClaudeCodeEvent[];
  } = {},
) {
  const starts: TurnStart[] = [];
  const connected = await connectHost(h, "host-1", {
    runner: {
      harnesses: [CLAUDE, OPENCODE],
      autoComplete: options.autoComplete,
      turnStartFields: options.turnStartFields,
      events: (start) => {
        starts.push(start);
        return (options.events ?? lines)(start);
      },
    },
  });
  const startOf = (turnId: string) =>
    starts.find((start) => start.turnId === turnId);
  const finish = () => {
    for (const runner of connected.runners.values()) runner.finishTurns();
  };
  return { ...connected, starts, startOf, finish };
}

const turnStatus = async (turnId: string) =>
  (
    await h.db.query<{ status: string }>(
      "SELECT status FROM turns WHERE id = $1",
      [turnId],
    )
  )[0]?.status;

const ended = (turnId: string) =>
  until(async () => {
    const status = await turnStatus(turnId);
    return status !== undefined && status !== "queued" && status !== "running";
  }, 10_000);

async function send(
  owner: ActiveUser,
  threadId: string,
  text = "Do the work",
): Promise<string> {
  const turnId = crypto.randomUUID();
  const sent = await owner.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text },
  );
  expect(sent.status).toBe(202);
  return turnId;
}

/** Sends a message, and waits until its turn has ended and stored its events. */
async function turn(
  owner: ActiveUser,
  threadId: string,
  text = "Do the work",
): Promise<string> {
  const turnId = await send(owner, threadId, text);
  await ended(turnId);
  return turnId;
}

const change = (
  owner: ActiveUser,
  threadId: string,
  body: { harness: string; dryRun?: boolean },
) => owner.client.req("PATCH", `/api/threads/${threadId}/harness`, body);

/** The turn token of a running turn, from its sealed row. */
async function turnToken(turnId: string): Promise<string> {
  const [row] = await h.db.query<{ token_sealed: string }>(
    "SELECT token_sealed FROM turn_tokens WHERE turn_id = $1",
    [turnId],
  );
  return h.box.open(row?.token_sealed as string, `turn:${turnId}`);
}

function transcript(
  token: string | undefined,
  query: Record<string, string>,
  base = h.huskBase,
) {
  return fetch(
    `${base}${TRANSCRIPT_ENDPOINT.path}?${new URLSearchParams(query)}`,
    token ? { headers: { authorization: `Bearer ${token}` } } : {},
  );
}

/** A token call, or, with `husk`, a husk call from that thread. */
const caller = (owner: ActiveUser, husk?: string): McpCaller =>
  husk
    ? {
        userId: owner.id,
        scope: "send",
        husk: { huskId: "husk-x", threadId: husk, turnId: "turn-x" },
      }
    : {
        userId: owner.id,
        scope: "send",
        tokenId: "test-token-id",
        tokenName: "test-token",
      };

async function tool(owner: ActiveUser, args: unknown, husk?: string) {
  const result = await callTool(
    mcpTools(h.app.services),
    caller(owner, husk),
    "set_thread_harness",
    args,
    (error) => {
      throw error;
    },
  );
  return result.structuredContent as Record<string, unknown> & {
    error?: { code: string };
  };
}

describe("a change of the harness", () => {
  test("during a running or a queued turn is refused with turn-active, and the harness stays", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host({ autoComplete: false });
    const running = await send(alice, threadId);
    await until(() => connected.startOf(running) !== undefined);
    const queued = await send(alice, threadId, "Next");
    expect(await turnStatus(queued)).toBe("queued");
    for (const dryRun of [false, true]) {
      const refused = await change(alice, threadId, {
        harness: "opencode",
        dryRun,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("turn-active");
    }
    const view = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(view.body.thread.harness).toBe("claude-code");
    connected.finish();
    await ended(running);
    await until(async () => (await turnStatus(queued)) === "running");
    const stillQueued = await change(alice, threadId, { harness: "opencode" });
    expect(stillQueued.body.error.code).toBe("turn-active");
    // The runner must have the turn before it can finish it.
    await until(() => connected.startOf(queued) !== undefined);
    connected.finish();
    await ended(queued);
  });

  test("between turns makes the next turn a seed turn of the old harness, and the turn after it resumes its session", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host();
    const first = await turn(alice, threadId, "one");
    expect(connected.startOf(first)?.seed).toBeUndefined();
    const second = await turn(alice, threadId, "two");
    expect(connected.startOf(second)?.resumeSessionId).toBe(`session-${first}`);
    expect(connected.startOf(second)?.seed).toBeUndefined();

    const changed = await change(alice, threadId, { harness: "opencode" });
    expect(changed.status).toBe(200);
    const body = SetThreadHarnessResponseSchema.parse(changed.body);
    expect(body.changed).toBe(true);
    expect(body.thread.harness).toBe("opencode");
    expect(body.estimate.billedToUserId).toBe(alice.id);

    const seeded = await turn(alice, threadId, "three");
    const start = connected.startOf(seeded);
    expect(start?.harness).toBe("opencode");
    expect(start?.resumeSessionId).toBeNull();
    expect(start?.seed?.fromHarness).toBe("claude-code");
    expect(start?.seed?.transcriptRef).toMatch(/^tr_/);

    const after = await turn(alice, threadId, "four");
    expect(connected.startOf(after)?.seed).toBeUndefined();
    expect(connected.startOf(after)?.resumeSessionId).toBe(`session-${seeded}`);
    const sessions = await h.db.query(
      "SELECT harness, session_id FROM thread_harness_sessions WHERE thread_id = $1 ORDER BY harness",
      [threadId],
    );
    expect(sessions).toEqual([
      { harness: "claude-code", session_id: `session-${second}` },
      { harness: "opencode", session_id: `session-${after}` },
    ]);
    const notices = await h.db.query<{ message: string }>(
      "SELECT message FROM thread_notices WHERE thread_id = $1 AND kind = $2",
      [threadId, HARNESS_CHANGED_KIND],
    );
    expect(notices.map((n) => n.message)).toEqual([
      "alice changed the harness from claude-code to opencode. The next turn rebuilds the session from the transcript. Earlier thinking is not carried over.",
    ]);
    const audit = await h.db.query<{ details: Record<string, string> }>(
      "SELECT details FROM audit_log WHERE action = 'thread.harness-changed'",
    );
    expect(audit.map((row) => row.details)).toEqual([
      { threadId, from: "claude-code", to: "opencode" },
    ]);
  });

  test("a switch back to a harness used before is a seed turn too", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host();
    await turn(alice, threadId);
    expect((await change(alice, threadId, { harness: "pi" })).status).toBe(200);
    // A second change before a turn keeps the harness of the transcript.
    expect(
      (await change(alice, threadId, { harness: "claude-code" })).status,
    ).toBe(200);
    const back = await turn(alice, threadId);
    expect(connected.startOf(back)?.seed?.fromHarness).toBe("claude-code");
    expect(connected.startOf(back)?.resumeSessionId).toBeNull();
  });

  test("on a thread with no transcript, the next turn is not a seed turn", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host();
    expect(
      (await change(alice, threadId, { harness: "opencode" })).status,
    ).toBe(200);
    const first = await turn(alice, threadId);
    expect(connected.startOf(first)?.seed).toBeUndefined();
    expect(connected.startOf(first)?.harness).toBe("opencode");
  });

  test("to opencode or pi by a sender with no API key is refused with harness-needs-api-key, also as a dry run", async () => {
    h = await startServer();
    const alice = await user("alice", "subscription");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    for (const harness of ["opencode", "pi"]) {
      for (const dryRun of [false, true]) {
        const refused = await change(alice, threadId, { harness, dryRun });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toEqual({
          code: "harness-needs-api-key",
          message: harnessNeedsApiKeyMessage(harness as "opencode"),
        });
      }
    }
    const view = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(view.body.thread.harness).toBe("claude-code");
    // Claude Code can use the subscription.
    const ok = await change(alice, threadId, { harness: "claude-code" });
    expect(ok.status).toBe(200);
    expect(ok.body.changed).toBe(false);
  });

  test("by a user who cannot send to the thread gets 404 or 403, and the harness stays", async () => {
    h = await startServer();
    const alice = await user("alice");
    const bob = await user("bob");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const hidden = await change(bob, threadId, { harness: "opencode" });
    expect(hidden.status).toBe(404);
    // Bob can read a public-read thread, but cannot send to it.
    await h.db.query(
      "UPDATE threads SET visibility = 'public-read' WHERE id = $1",
      [threadId],
    );
    const readOnly = await change(bob, threadId, { harness: "opencode" });
    expect(readOnly.status).toBe(403);
    // A public-read-write thread takes a change from each user.
    await h.db.query(
      "UPDATE threads SET visibility = 'public-read-write' WHERE id = $1",
      [threadId],
    );
    const other = await change(bob, threadId, {
      harness: "opencode",
      dryRun: true,
    });
    expect(other.status).toBe(200);
    const [row] = await h.db.query<{ harness: string }>(
      "SELECT harness FROM threads WHERE id = $1",
      [threadId],
    );
    expect(row?.harness).toBe("claude-code");
  });
});

describe("the cost estimate", () => {
  test("is the prompt tokens of the last model call of the last turn with usage, billed to the caller, and a dry run changes nothing", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    await host();
    const none = await change(alice, threadId, {
      harness: "opencode",
      dryRun: true,
    });
    expect(none.status).toBe(200);
    expect(SetThreadHarnessResponseSchema.parse(none.body)).toMatchObject({
      changed: false,
      estimate: { inputTokens: null, billedToUserId: alice.id },
    });
    const first = await turn(alice, threadId);
    const second = await turn(alice, threadId);
    const usage = (
      turnId: string,
      tokens: [number, number, number, number],
      at: string,
    ) =>
      h.db.query(
        `INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens,
           cache_creation_input_tokens, cache_read_input_tokens, at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [turnId, alice.id, ...tokens, at],
      );
    await usage(first, [9000, 10, 0, 0], "2026-01-01T00:00:00Z");
    await usage(second, [100, 50, 1000, 20000], "2026-01-01T00:01:00Z");
    await usage(second, [200, 60, 2000, 30000], "2026-01-01T00:02:00Z");
    const dry = await change(alice, threadId, {
      harness: "opencode",
      dryRun: true,
    });
    expect(dry.body).toMatchObject({
      changed: false,
      estimate: { inputTokens: 32200, billedToUserId: alice.id },
    });
    expect(dry.body.thread.harness).toBe("claude-code");
    const [row] = await h.db.query<{
      harness: string;
      claude_session_id: string | null;
      seed_from_harness: string | null;
    }>(
      "SELECT harness, claude_session_id, seed_from_harness FROM threads WHERE id = $1",
      [threadId],
    );
    expect(row).toEqual({
      harness: "claude-code",
      claude_session_id: `session-${second}`,
      seed_from_harness: null,
    });
    // The same estimate with the change, for the caller.
    const bob = await user("bob");
    await h.db.query(
      "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
      [threadId, bob.id],
    );
    const real = await change(bob, threadId, { harness: "opencode" });
    expect(real.body).toMatchObject({
      changed: true,
      estimate: { inputTokens: 32200, billedToUserId: bob.id },
    });
  });
});

describe("the transcript endpoint", () => {
  async function seedTurn() {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const other = await thread(alice, projectId);
    // A project secret, so that the page must mask it in a prompt (#1142).
    const secret = await alice.client.req(
      "PUT",
      `/api/projects/${projectId}/secrets/API_TOKEN`,
      { value: SECRET },
    );
    expect(secret.status).toBe(200);
    // A turn with "quiet" in its text prints no line.
    const connected = await host({
      autoComplete: false,
      events: (start) => (start.text.endsWith("quiet") ? [] : lines(start)),
    });
    const done = async (
      text: string,
      on = threadId,
      during?: () => Promise<void>,
    ) => {
      const turnId = await send(alice, on, text);
      await until(() => connected.startOf(turnId) !== undefined);
      await during?.();
      if (!text.endsWith("quiet")) {
        await until(async () => {
          const rows = await h.db.query(
            "SELECT 1 FROM turn_events WHERE turn_id = $1 AND event->>'type' = 'turn.event'",
            [turnId],
          );
          return rows.length >= 2;
        });
      }
      connected.finish();
      await ended(turnId);
      return turnId;
    };
    const one = await done("one");
    const quiet = await done(`The token is ${SECRET}, be quiet`);
    // A turn cancelled while queued got no turn.start, so the page has no
    // item for it.
    let cancelled = "";
    const two = await done("two", threadId, async () => {
      cancelled = await send(alice, threadId, "never sent");
      expect(await turnStatus(cancelled)).toBe("queued");
      await h.app.services.turns.cancel(threadId, cancelled);
      await ended(cancelled);
    });
    expect(await turnStatus(cancelled)).toBe("cancelled");
    expect(connected.startOf(cancelled)).toBeUndefined();
    // One stored row that gives three events, so a page can end inside it.
    await h.db.query(
      "INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb)",
      [
        threadId,
        two,
        JSON.stringify({
          type: "turn.event",
          turnId: two,
          seq: 50,
          events: ["a", "b", "c"].map((text) => ({
            kind: "text",
            parentCallId: null,
            partId: `part-${text}`,
            text,
          })),
        }),
      ],
    );
    await done("elsewhere", other);
    expect(
      (await change(alice, threadId, { harness: "opencode" })).status,
    ).toBe(200);
    const seeded = await send(alice, threadId, "three");
    await until(() => connected.startOf(seeded) !== undefined);
    const ref = connected.startOf(seeded)?.seed?.transcriptRef as string;
    expect(ref).toBeDefined();
    // A running turn of the other thread, for its token.
    const otherTurn = await send(alice, other, "other");
    await until(() => connected.startOf(otherTurn) !== undefined);
    return {
      alice,
      threadId,
      other,
      one,
      quiet,
      two,
      cancelled,
      seeded,
      ref,
      otherTurn,
      connected,
    };
  }

  test("gives the events of the thread's earlier turns in order with the seed turn's token, page by page", async () => {
    const f = await seedTurn();
    const token = await turnToken(f.seeded);
    const all = await transcript(token, { ref: f.ref });
    expect(all.status).toBe(200);
    expect(all.headers.get("cache-control")).toBe("no-store");
    const page = TranscriptPageSchema.parse(await all.json());
    expect(page.nextCursor).toBeNull();
    const summary = page.items.map((item) => [
      item.turnId,
      item.seq,
      item.event.kind,
      item.event.kind === "text" || item.event.kind === "prompt"
        ? item.event.text
        : undefined,
    ]);
    // Each turn starts with its seq 0 prompt: the text of its turn.start.
    // The quiet turn has no stored events, but has its prompt, masked.
    const sent = (turnId: string) => f.connected.startOf(turnId)?.text;
    expect(sent(f.one)).toContain("one");
    expect(sent(f.quiet)).toContain(SECRET);
    expect(summary).toEqual([
      [f.one, 0, "prompt", sent(f.one)],
      [f.one, 1, "session", undefined],
      [f.one, 2, "text", "Answer to one"],
      [f.quiet, 0, "prompt", expect.not.stringContaining(SECRET)],
      [f.two, 0, "prompt", sent(f.two)],
      [f.two, 1, "session", undefined],
      [f.two, 2, "text", "Answer to two"],
      [f.two, 50, "text", "a"],
      [f.two, 50, "text", "b"],
      [f.two, 50, "text", "c"],
    ]);
    expect(page.items.some((item) => item.turnId === f.cancelled)).toBe(false);
    expect(JSON.stringify(page)).not.toContain(SECRET);
    const quietPrompt = page.items.find((item) => item.turnId === f.quiet);
    expect(quietPrompt?.event).toMatchObject({
      kind: "prompt",
      parentCallId: null,
      text: expect.stringContaining(", be quiet"),
    });
    // One event a page, with the cursor of each page.
    const paged: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 20; i++) {
      const reply = await transcript(token, {
        ref: f.ref,
        limit: "1",
        ...(after && { after }),
      });
      expect(reply.status).toBe(200);
      const next = TranscriptPageSchema.parse(await reply.json());
      expect(next.items.length).toBe(1);
      paged.push(
        `${next.items[0]?.turnId}:${next.items[0]?.seq}:${next.items[0]?.event.kind}`,
      );
      if (next.nextCursor === null) break;
      after = next.nextCursor;
    }
    // The cursor moves across each seq 0 item, also of a turn with no events.
    expect(paged).toEqual(
      summary.map(([turnId, seq, kind]) => `${turnId}:${seq}:${kind}`),
    );
    // Pages of 2 and 3 cross the turns at other places.
    for (const limit of ["2", "3"]) {
      const kinds: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const reply = await transcript(token, {
          ref: f.ref,
          limit,
          ...(cursor && { after: cursor }),
        });
        const next = TranscriptPageSchema.parse(await reply.json());
        kinds.push(
          ...next.items.map(
            (item) => `${item.turnId}:${item.seq}:${item.event.kind}`,
          ),
        );
        if (next.nextCursor === null) break;
        cursor = next.nextCursor;
      }
      expect(kinds).toEqual(paged);
    }
    const bad = await transcript(token, { ref: f.ref, after: "nope" });
    expect(bad.status).toBe(400);
    // A cursor past the last turn.
    const past = await transcript(token, { ref: f.ref, after: "99.0.0" });
    expect(past.status).toBe(400);
    // The prompt is the stored turn.start text, not the message again: a
    // turn.start can also hold earlier messages that did not reach the
    // runner (#670).
    const [stored] = await h.db.query<{ start_text: string }>(
      "SELECT start_text FROM turns WHERE id = $1",
      [f.one],
    );
    expect(stored?.start_text).toBe(sent(f.one) as string);
    await h.db.query("UPDATE turns SET start_text = $2 WHERE id = $1", [
      f.one,
      "The text that turn.start had",
    ]);
    const again1 = TranscriptPageSchema.parse(
      await (await transcript(token, { ref: f.ref, limit: "1" })).json(),
    );
    expect(again1.items[0]?.event).toMatchObject({
      kind: "prompt",
      text: "The text that turn.start had",
    });
    // A resend of turn.start, as after a channel reconnect, decides the seed
    // again: it keeps the turn's ref, and the endpoint still takes it.
    const again = await turnSeed(h.db, f.seeded);
    expect(again).toEqual({ fromHarness: "claude-code", transcriptRef: f.ref });
    expect((await transcript(token, { ref: f.ref })).status).toBe(200);
    f.connected.finish();
  });

  test("refuses another thread's token, a wrong ref, no token, and an ended turn's token; the web listener has no such route", async () => {
    const f = await seedTurn();
    const token = await turnToken(f.seeded);
    const otherToken = await turnToken(f.otherTurn);
    expect((await transcript(otherToken, { ref: f.ref })).status).toBe(404);
    expect((await transcript(token, { ref: `${f.ref}x` })).status).toBe(404);
    expect((await transcript(undefined, { ref: f.ref })).status).toBe(401);
    expect(
      (await transcript("hdt_not-a-real-token", { ref: f.ref })).status,
    ).toBe(401);
    expect((await transcript(token, { ref: f.ref }, h.base)).status).toBe(404);
    const posted = await fetch(`${h.huskBase}${TRANSCRIPT_ENDPOINT.path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(posted.status).toBe(405);
    const browser = await fetch(
      `${h.huskBase}${TRANSCRIPT_ENDPOINT.path}?ref=${f.ref}`,
      { headers: { authorization: `Bearer ${token}`, origin: "https://x" } },
    );
    expect(browser.status).toBe(403);
    f.connected.finish();
    await ended(f.seeded);
    expect((await transcript(token, { ref: f.ref })).status).toBe(401);
  });

  test("cuts a tool.result over the size limit and keeps the stored, masked text", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const big = "x".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES + 10);
    const connected = await host({
      autoComplete: false,
      events: (start) => [
        ...lines(start),
        {
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: big },
            ],
          },
          parent_tool_use_id: null,
        },
      ],
    });
    const first = await send(alice, threadId);
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM turn_events WHERE turn_id = $1 AND event->>'type' = 'turn.event'",
        [first],
      );
      return rows.length >= 3;
    });
    connected.finish();
    await ended(first);
    // A row in the events shape from before the size limit (#1084) keeps
    // its full output in the database.
    await h.db.query(
      "INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb)",
      [
        threadId,
        first,
        JSON.stringify({
          type: "turn.event",
          turnId: first,
          seq: 99,
          events: [
            {
              kind: "tool.result",
              parentCallId: null,
              callId: "toolu_old",
              isError: false,
              output: big,
            },
          ],
        }),
      ],
    );
    await change(alice, threadId, { harness: "opencode" });
    const seeded = await send(alice, threadId);
    await until(() => connected.startOf(seeded) !== undefined);
    const ref = connected.startOf(seeded)?.seed?.transcriptRef as string;
    const reply = await transcript(await turnToken(seeded), { ref });
    expect(reply.status).toBe(200);
    const page = TranscriptPageSchema.parse(await reply.json());
    const results = page.items.filter(
      (item) => item.event.kind === "tool.result",
    );
    expect(results.length).toBe(2);
    for (const result of results) {
      expect(result.event).toMatchObject({ truncated: true });
    }
    expect(results[1]?.seq).toBe(99);
    connected.finish();
  });
});

describe("the seed of a turn", () => {
  test("a runner that does not list seed gets no seed and a new session, and the thread gets one notice", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host({
      turnStartFields: TURN_START_OPTIONAL_FIELDS.filter((f) => f !== "seed"),
    });
    await turn(alice, threadId);
    await change(alice, threadId, { harness: "opencode" });
    const seeded = await turn(alice, threadId);
    const start = connected.startOf(seeded);
    expect(start && "seed" in start).toBe(false);
    expect(start?.resumeSessionId).toBeNull();
    const notices = await h.db.query(
      "SELECT 1 FROM thread_notices WHERE thread_id = $1 AND kind = $2",
      [threadId, SEED_NOT_SUPPORTED_KIND],
    );
    expect(notices.length).toBe(1);
    // That turn's new session ends the seed state.
    const after = await turn(alice, threadId);
    expect(connected.startOf(after)?.resumeSessionId).toBe(`session-${seeded}`);
  });

  test("after a lost backup, the next turn is a seed turn of the thread's own harness", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host();
    await turn(alice, threadId);
    // What a restore with no backup runs for the husk's threads (#613).
    for (const sql of LOST_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    const seeded = await turn(alice, threadId);
    expect(connected.startOf(seeded)?.seed?.fromHarness).toBe("claude-code");
    expect(connected.startOf(seeded)?.resumeSessionId).toBeNull();
    // After a switch and its seed turn, a lost backup seeds from the new
    // harness: the seed turn's session ended the old seed state.
    await change(alice, threadId, { harness: "opencode" });
    const switched = await turn(alice, threadId);
    expect(connected.startOf(switched)?.seed?.fromHarness).toBe("claude-code");
    for (const sql of LOST_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    const lost = await turn(alice, threadId);
    expect(connected.startOf(lost)?.seed?.fromHarness).toBe("opencode");
  });

  test("after Start fresh and the spawn with no backup, the next turn is not a seed turn, but a harness change after Start fresh still seeds", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host();
    await turn(alice, threadId);
    // Start fresh, then the spawn of the new husk, which has no backup.
    const freshThenSpawn = async () => {
      for (const sql of FRESH_SESSIONS_SQL) await h.db.query(sql, [threadId]);
      for (const sql of LOST_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    };
    await freshThenSpawn();
    const fresh = await turn(alice, threadId);
    expect(connected.startOf(fresh)?.seed).toBeUndefined();
    expect(connected.startOf(fresh)?.resumeSessionId).toBeNull();
    // That turn's session ends the mark: a later lost backup seeds again.
    for (const sql of LOST_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    const lost = await turn(alice, threadId);
    expect(connected.startOf(lost)?.seed?.fromHarness).toBe("claude-code");
    // A change after Start fresh, before the spawn, still seeds.
    for (const sql of FRESH_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    expect(
      (await change(alice, threadId, { harness: "opencode" })).status,
    ).toBe(200);
    for (const sql of LOST_SESSIONS_SQL) await h.db.query(sql, [threadId]);
    const switched = await turn(alice, threadId);
    expect(connected.startOf(switched)?.seed?.fromHarness).toBe("claude-code");
  });

  test("a seed turn that fails before its session leaves the next turn a seed turn", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    let sessions = true;
    const connected = await host({
      events: (start) => (sessions ? lines(start) : []),
    });
    await turn(alice, threadId);
    await change(alice, threadId, { harness: "opencode" });
    sessions = false;
    const failed = await turn(alice, threadId);
    expect(connected.startOf(failed)?.seed).toBeDefined();
    const next = await turn(alice, threadId);
    expect(connected.startOf(next)?.seed).toBeDefined();
    expect(connected.startOf(next)?.seed?.transcriptRef).not.toBe(
      connected.startOf(failed)?.seed?.transcriptRef,
    );
  });
});

describe("the MCP tool set_thread_harness", () => {
  test("changes the harness with an MCP token, and records the token in the audit row", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const dry = await tool(alice, {
      threadId,
      harness: "opencode",
      dryRun: true,
    });
    expect(dry).toMatchObject({
      changed: false,
      estimate: { inputTokens: null, billedToUserId: alice.id },
    });
    const made = await tool(alice, { threadId, harness: "opencode" });
    expect(SetThreadHarnessResponseSchema.parse(made)).toMatchObject({
      changed: true,
      thread: { harness: "opencode" },
    });
    const audit = await h.db.query<{ details: Record<string, string> }>(
      "SELECT details FROM audit_log WHERE action = 'thread.harness-changed'",
    );
    expect(audit.map((row) => row.details)).toEqual([
      {
        tokenId: "test-token-id",
        threadId,
        from: "claude-code",
        to: "opencode",
      },
    ]);
  });

  test("a husk call has the rules of a token call: its user is the caller, and the audit row names the husk's thread (#1087 Q1 B)", async () => {
    h = await startServer();
    const alice = await user("alice");
    const bob = await user("bob");
    const carol = await user("carol", "subscription");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const agentThread = await thread(alice, projectId);
    // Bob and Carol can send to the thread.
    await h.db.query(
      "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2), ($1, $3)",
      [threadId, bob.id, carol.id],
    );
    const dry = await tool(
      bob,
      { threadId, harness: "opencode", dryRun: true },
      agentThread,
    );
    expect(dry).toMatchObject({
      changed: false,
      estimate: { inputTokens: null, billedToUserId: bob.id },
    });
    // The API key check uses the user of the husk call.
    const noKey = await tool(carol, { threadId, harness: "pi" }, agentThread);
    expect(noKey.error?.code).toBe("harness-needs-api-key");
    const made = await tool(
      bob,
      { threadId, harness: "opencode" },
      agentThread,
    );
    expect(SetThreadHarnessResponseSchema.parse(made)).toMatchObject({
      changed: true,
      thread: { harness: "opencode" },
      estimate: { billedToUserId: bob.id },
    });
    const audit = await h.db.query<{
      actor_user_id: string;
      details: Record<string, string>;
    }>(
      "SELECT actor_user_id, details FROM audit_log WHERE action = 'thread.harness-changed'",
    );
    expect(audit).toEqual([
      {
        actor_user_id: bob.id,
        details: {
          huskThreadId: agentThread,
          threadId,
          from: "claude-code",
          to: "opencode",
        },
      },
    ]);
    // A user who cannot send to the thread gets not-found from a husk too.
    const dave = await user("dave");
    const hidden = await tool(dave, { threadId, harness: "pi" }, agentThread);
    expect(hidden.error?.code).toBe("not-found");
  });

  test("an agent in a husk cannot change the harness of its own thread during its turn", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    const connected = await host({ autoComplete: false });
    const running = await send(alice, threadId);
    await until(() => connected.startOf(running) !== undefined);
    const refused = await tool(
      alice,
      { threadId, harness: "opencode" },
      threadId,
    );
    expect(refused.error?.code).toBe("turn-active");
    const view = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(view.body.thread.harness).toBe("claude-code");
    connected.finish();
    await ended(running);
  });
});

describe("the migration", () => {
  const dbs: Db[] = [];
  afterEach(async () => {
    for (const db of dbs.splice(0)) await db.close();
  });

  test("keeps the session of each thread as the session of its harness", async () => {
    const db = await createTestDb({ migrate: false });
    dbs.push(db);
    // The migrations before this one only: a later one can need its column.
    const index = MIGRATIONS.findIndex((m) =>
      m.name.endsWith("-harness-switch.sql"),
    );
    expect(index).toBeGreaterThan(0);
    const before = MIGRATIONS.slice(0, index);
    await migrate(db, before);
    await db.query(
      `INSERT INTO users (id, username, display_name, password_hash)
       VALUES ('u1', 'alice', 'Alice', 'x')`,
    );
    await db.query(
      `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity)
       VALUES ('p1', 'u1', 'o/r', 'main', '{"cpus":2,"memoryMiB":4096,"diskGiB":20}', 'creator')`,
    );
    await db.query(
      `INSERT INTO threads (id, project_id, creator_user_id, title, claude_session_id, harness)
       VALUES ('t1', 'p1', 'u1', 'A', 's1', 'claude-code'),
              ('t2', 'p1', 'u1', 'B', NULL, 'claude-code'),
              ('t3', 'p1', 'u1', 'C', 's3', 'opencode')`,
    );
    await migrate(db);
    const rows = await db.query(
      "SELECT thread_id, harness, session_id FROM thread_harness_sessions ORDER BY thread_id",
    );
    expect(rows).toEqual([
      { thread_id: "t1", harness: "claude-code", session_id: "s1" },
      { thread_id: "t3", harness: "opencode", session_id: "s3" },
    ]);
  });
});
