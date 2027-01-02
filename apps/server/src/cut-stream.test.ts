import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  CreateProjectResponseSchema,
  encodeLine,
  fromClaudeCode,
  MASKED,
  type StreamChannel,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
} from "@holographic-donkey/protocol";
import {
  CUTS,
  cutLeaks,
  expectNoPrefix,
  INNER,
  OUTER,
  QUOTED,
  SECRET,
  VALUES,
} from "./test/cut-lines.ts";
import {
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// A secret that crosses a cut of the runner's translation is not stored and
// does not reach the browser (#1140).

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

test("a secret that crosses each cut of fromClaudeCode() is not in the stored events or the browser frames", async () => {
  const alice = await activeUser(h, "alice");
  const saved = await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real-0001",
  });
  expect(saved.status).toBe(200);
  const made = await alice.client.req("POST", "/api/projects", {
    name: "Notes",
  });
  const { project } = CreateProjectResponseSchema.parse(made.body);
  for (const [name, value] of [
    ["PROBE_TOKEN", SECRET],
    ["PROBE_QUOTED", QUOTED],
    ["PROBE_PASSWORD", INNER],
    ["PROBE_URL", OUTER],
  ] as const) {
    const put = await alice.client.req(
      "PUT",
      `/api/projects/${project.id}/secrets/${name}`,
      { value },
    );
    expect(put.status).toBe(200);
  }
  const created = await alice.client.req("POST", "/api/threads", {
    projectId: project.id,
    title: "Work",
  });
  const threadId = created.body.thread.id as string;
  let channel: StreamChannel | undefined;
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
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
    text: "Go",
  });
  await until(async () => {
    const rows = await h.db.query(
      "SELECT 1 FROM turns WHERE id = $1 AND started_at IS NOT NULL",
      [turnId],
    );
    return rows.length === 1;
  });

  let seq = 0;
  const send = async (line: Record<string, unknown>) => {
    seq += 1;
    channel?.write(encodeLine({ type: "turn.event", turnId, seq, ...line }));
    await until(async () => {
      const [row] = await h.db.query(
        "SELECT last_event_seq FROM turns WHERE id = $1",
        [turnId],
      );
      return Number(row?.last_event_seq) >= seq;
    });
  };
  // The `events` shape: the runner translated and cut each line.
  for (const cut of CUTS) {
    for (const value of VALUES) {
      // The cut of the URL is after the whole password in it.
      const keep = value === OUTER ? 40 : 10;
      await send({ events: fromClaudeCode(cut.line(value, keep)) });
    }
  }
  // The old `event` shape: the server masks the whole line, then cuts it.
  // The line is over the limit before the mask, and under it after.
  const pad = TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES - 20;
  const old: ClaudeCodeEvent = {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_old",
          content: `${"a".repeat(pad)}${SECRET} end`,
        },
      ],
    },
    parent_tool_use_id: null,
  };
  await send({ event: old });
  const agentFrames = () =>
    frames.map((f) => JSON.parse(f)).filter((m) => m.type === "agent-event");
  const turnEventFrames = () =>
    agentFrames().filter((m) => m.event.type === "turn.event");
  await until(() => turnEventFrames().length === seq);
  ws.close();

  const rows = await h.db.query<{ event: unknown }>(
    `SELECT event FROM turn_events
     WHERE thread_id = $1 AND turn_id = $2 AND event->>'type' = 'turn.event'
     ORDER BY seq`,
    [threadId, turnId],
  );
  const events = rows.map((row) =>
    typeof row.event === "string" ? JSON.parse(row.event) : row.event,
  );
  expect(events.length).toBe(seq);
  expect(turnEventFrames().map((m) => m.event)).toEqual(events);
  for (const item of [...events, ...frames.map((f) => JSON.parse(f))]) {
    for (const value of VALUES) {
      expect(cutLeaks(item, value)).toBe(false);
      expectNoPrefix(item, value);
    }
  }
  // The old shape keeps its masking: the whole value is masked before the cut.
  const last = events.at(-1) as { events: Record<string, unknown>[] };
  expect(last.events).toEqual([
    {
      kind: "tool.result",
      parentCallId: null,
      callId: "toolu_old",
      output: `${"a".repeat(pad)}${MASKED} end`,
      isError: false,
    },
  ]);
});
