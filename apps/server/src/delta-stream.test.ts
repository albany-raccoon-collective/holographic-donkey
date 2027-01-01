import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CreateProjectResponseSchema,
  encodeLine,
  type StreamChannel,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";
import {
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// Streaming text pieces reach the browser masked, and are not stored
// (#1085, #1060 D-Q2 A).

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

// Test values only.
const SECRET = "probe-stream-value-not-real";

/** Frames of the browser stream, parsed. */
type Frame = {
  type: string;
  seq?: number;
  event?: { type: string; turnId?: string; events?: TranscriptEvent[] };
};

/** A thread whose project has the secret, a started turn, and its browser stream. */
async function started() {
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
  const put = await alice.client.req(
    "PUT",
    `/api/projects/${project.id}/secrets/PROBE_TOKEN`,
    { value: SECRET },
  );
  expect(put.status).toBe(200);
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
  const raw: string[] = [];
  ws.onmessage = (m) => raw.push(String(m.data));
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
  /** Sends one runner line, and waits until the server handled it. */
  const line = async (events: TranscriptEvent[], skip = 0) => {
    seq += 1 + skip;
    channel?.write(encodeLine({ type: "turn.event", turnId, seq, events }));
    await until(async () => {
      const [row] = await h.db.query(
        "SELECT last_event_seq FROM turns WHERE id = $1",
        [turnId],
      );
      return Number(row?.last_event_seq) >= seq;
    });
  };
  /** Sends a `turn.dropped` for the next `dropped` lines, and waits until the server handled it. */
  const drop = async (dropped: number) => {
    const afterSeq = seq;
    seq += dropped;
    channel?.write(
      encodeLine({
        type: "turn.dropped",
        turnId,
        dropped,
        afterSeq,
        throughSeq: seq,
      }),
    );
    await until(async () => {
      const [row] = await h.db.query(
        "SELECT last_event_seq FROM turns WHERE id = $1",
        [turnId],
      );
      return Number(row?.last_event_seq) >= seq;
    });
  };
  const end = async () => {
    channel?.write(
      encodeLine({
        type: "turn.ended",
        turnId,
        outcome: { status: "completed" },
      }),
    );
    await until(() => raw.some((f) => f.includes('"turn.ended"')));
    ws.close();
  };
  const frames = () => raw.map((f) => JSON.parse(f) as Frame);
  /** The text of the `part.delta` pieces that the browser got, for each part. */
  const sent = () => {
    const out = new Map<string, string>();
    for (const frame of frames()) {
      for (const item of frame.event?.events ?? []) {
        if (item.kind !== "part.delta") continue;
        out.set(item.partId, (out.get(item.partId) ?? "") + item.text);
      }
    }
    return out;
  };
  const rows = async () =>
    (
      await h.db.query<{ event: unknown }>(
        "SELECT event FROM turn_events WHERE thread_id = $1 ORDER BY seq",
        [threadId],
      )
    ).map((row) =>
      typeof row.event === "string" ? row.event : JSON.stringify(row.event),
    );
  return { threadId, turnId, line, drop, end, raw, frames, sent, rows };
}

const delta = (text: string, partId = "p1"): TranscriptEvent => ({
  kind: "part.delta",
  parentCallId: null,
  partId,
  part: "text",
  text,
});
const whole = (text: string, partId = "p1"): TranscriptEvent => ({
  kind: "text",
  parentCallId: null,
  partId,
  text,
});

/** No part of the secret of at least 6 characters is in any text. */
function expectNoSecret(texts: string[]) {
  for (const text of texts) {
    for (let i = 0; i + 6 <= SECRET.length; i++) {
      expect(text).not.toContain(SECRET.slice(i, i + 6));
    }
  }
}

const PAD = " and some more words".repeat(10);

describe("part.delta stream", () => {
  test("a secret split across 2 pieces never reaches the browser or the stored events", async () => {
    const t = await started();
    const text = `Key: ${SECRET}${PAD}`;
    const cut = 5 + 10;
    await t.line([delta(text.slice(0, cut))]);
    await t.line([delta(text.slice(cut))]);
    await t.line([whole(text)]);
    await t.end();
    expectNoSecret([...t.raw, ...(await t.rows())]);
    const sent = t.sent().get("p1") ?? "";
    expect(sent.startsWith("Key: [secret] and some")).toBe(true);
    // The pieces are not stored; the whole block is, masked.
    const stored = await t.rows();
    expect(stored.some((row) => row.includes("part.delta"))).toBe(false);
    expect(stored.some((row) => row.includes(`Key: [secret]${PAD}`))).toBe(
      true,
    );
  });

  test("a secret split across 3 and more pieces never reaches the browser or the stored events", async () => {
    const t = await started();
    const text = `Key: ${SECRET}${PAD}`;
    const cuts = [3, 8, 12, 13, 20, 29, 40, text.length];
    let from = 0;
    for (const cut of cuts) {
      await t.line([delta(text.slice(from, cut))]);
      from = cut;
    }
    await t.line([whole(text)]);
    await t.end();
    expectNoSecret([...t.raw, ...(await t.rows())]);
    expect((t.sent().get("p1") ?? "").startsWith("Key: [secret]")).toBe(true);
  });

  test("a secret at the end of the last piece is masked when the whole block comes", async () => {
    const t = await started();
    const text = `${PAD} key: ${SECRET}`;
    await t.line([delta(text.slice(0, text.length - 10))]);
    await t.line([delta(text.slice(text.length - 10))]);
    await t.line([whole(text)]);
    await t.end();
    expectNoSecret([...t.raw, ...(await t.rows())]);
    // The plain text before the hold-back came as pieces.
    expect((t.sent().get("p1") ?? "").length).toBeGreaterThan(0);
    const stored = await t.rows();
    expect(stored.some((row) => row.includes(`${PAD} key: [secret]`))).toBe(
      true,
    );
  });

  test("two parts that stream at the same time keep separate buffers", async () => {
    const t = await started();
    const a = `A: ${SECRET}${PAD}`;
    const b = `B: ${SECRET}${PAD}`;
    await t.line([delta(a.slice(0, 9), "pa"), delta(b.slice(0, 20), "pb")]);
    await t.line([delta(b.slice(20), "pb")]);
    await t.line([delta(a.slice(9), "pa")]);
    await t.line([whole(a, "pa"), whole(b, "pb")]);
    await t.end();
    expectNoSecret([...t.raw, ...(await t.rows())]);
    const sent = t.sent();
    expect((sent.get("pa") ?? "").startsWith("A: [secret] and")).toBe(true);
    expect((sent.get("pb") ?? "").startsWith("B: [secret] and")).toBe(true);
  });

  test("text with no secret reaches the browser with the hold-back, in seq order with the stored events", async () => {
    const t = await started();
    const text = `Plain text.${PAD}${PAD}`;
    await t.line([delta(text.slice(0, 100))]);
    await t.line([delta(text.slice(100))]);
    await t.line([whole(text)]);
    await t.end();
    const sent = t.sent().get("p1") ?? "";
    expect(text.startsWith(sent)).toBe(true);
    // Each frame is sent with a larger seq than the one before, so a
    // browser that skips an old seq gets them all.
    const seqs = t
      .frames()
      .filter((f) => f.type === "agent-event")
      .map((f) => f.seq ?? 0);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);
    const kinds = t
      .frames()
      .flatMap((f) => (f.event?.events ?? []).map((item) => item.kind));
    expect(kinds).toEqual(["part.delta", "part.delta", "text"]);
  });

  test("a lost line stops the streaming of the turn", async () => {
    const t = await started();
    const text = `Plain text.${PAD}${PAD}`;
    await t.line([delta(text.slice(0, 100))]);
    await until(() => t.sent().has("p1"));
    const before = t.sent().get("p1") ?? "";
    expect(before.length).toBeGreaterThan(0);
    // Line 2 is lost: the joined text would not be whole.
    await t.line([delta(text.slice(120))], 1);
    await t.line([delta(PAD)]);
    await t.line([whole(text)]);
    await t.end();
    expect(t.sent().get("p1")).toBe(before);
  });

  test("a turn.dropped stops the streaming of the turn", async () => {
    const t = await started();
    const text = `${PAD} key: ${SECRET}${PAD}`;
    const cut = PAD.length + 6 + 10;
    await t.line([delta(text.slice(0, cut))]);
    await until(() => t.sent().has("p1"));
    const before = t.sent().get("p1") ?? "";
    await t.drop(2);
    await t.line([delta(text.slice(cut))]);
    await t.line([delta(PAD)]);
    await t.line([whole(text)]);
    await t.end();
    expectNoSecret([...t.raw, ...(await t.rows())]);
    expect(t.sent().get("p1")).toBe(before);
  });
});
