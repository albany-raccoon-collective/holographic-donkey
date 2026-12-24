import { expect, test } from "bun:test";
import { type Hd, HdToolError, type Received } from "./hd.ts";
import type { Log } from "./log.ts";
import {
  backoffMs,
  Claims,
  handle,
  IDLE_WAIT_MS,
  MAX_BACKOFF_MS,
  runReceiver,
} from "./receiver.ts";
import { testMessage } from "./test/fake-hd.ts";

const silent: Log = { info() {}, warn() {} };

/** An `Hd` whose `receive` gives the next step: a result, or an error. */
function scriptedHd(steps: (Received | Error)[]) {
  const acks: string[][] = [];
  const hd: Hd = {
    async receive() {
      const step = steps.shift();
      if (!step) return new Promise<never>(() => {});
      if (step instanceof Error) throw step;
      return step;
    },
    async ack(ids) {
      acks.push(ids);
      return ids;
    },
    reply: async () => ({}),
    send: async () => ({}),
    close: async () => {},
  };
  return { hd, acks };
}

const page = (ids: string[], dropped: string[] = []): Received => ({
  messages: ids.map((id) => testMessage(id)),
  dropped,
  more: false,
});

test("backoff doubles from 1 s and stops at 60 s", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7, 50].map(backoffMs)).toEqual([
    1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
  ]);
});

/** Runs the loop until `count` messages are delivered, with no real waits. */
async function runSteps(steps: (Received | Error)[], count: number) {
  const { hd, acks } = scriptedHd(steps);
  const delivered: string[] = [];
  const sleeps: number[] = [];
  const stop = new AbortController();
  void runReceiver(
    {
      hd,
      claims: new Claims(),
      log: silent,
      deliver: async (e) => {
        delivered.push(e.meta.message_id ?? "");
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
    stop.signal,
  );
  const end = Date.now() + 5000;
  while (delivered.length < count) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
  await Bun.sleep(10);
  stop.abort();
  return { acks, delivered, sleeps };
}

test("waits with backoff after each error, and resets after a success", async () => {
  const net = new TypeError("fetch failed");
  const res = await runSteps([net, net, net, page(["a"]), net, page(["b"])], 2);
  expect(res.sleeps).toEqual([1000, 2000, 4000, 1000]);
  expect(res.delivered).toEqual(["a", "b"]);
  expect(res.acks).toEqual([["a"], ["b"]]);
});

test("rate-limited waits retryAfterSeconds, or 60 s without it", async () => {
  const res = await runSteps(
    [
      new HdToolError("rate-limited", "slow down", 7),
      new HdToolError("rate-limited", "slow down"),
      new HdToolError("rate-limited", "slow down", 3600),
      page(["a"]),
    ],
    1,
  );
  expect(res.sleeps).toEqual([7000, MAX_BACKOFF_MS, 60_000]);
});

test("waits 1 s after a page that gave no new message", async () => {
  const res = await runSteps(
    [page(["a"]), page(["a"]), page([]), page([], ["bad"]), page(["a", "b"])],
    2,
  );
  expect(res.delivered).toEqual(["a", "b"]);
  expect(res.sleeps).toEqual([IDLE_WAIT_MS, IDLE_WAIT_MS, IDLE_WAIT_MS]);
  expect(IDLE_WAIT_MS).toBe(1000);
});

test("a message is delivered once, also when HD returns it again before the ack", async () => {
  const res = await runSteps([page(["a", "b"]), page(["b", "c"])], 3);
  expect(res.delivered).toEqual(["a", "b", "c"]);
  expect(res.acks).toEqual([
    ["a", "b"],
    ["b", "c"],
  ]);
});

test("a message whose delivery fails is not acked, and comes again", async () => {
  const { hd, acks } = scriptedHd([]);
  const claims = new Claims();
  let fail = true;
  const given: string[] = [];
  const give = async (m: { id: string }) => {
    if (m.id === "b" && fail) throw new Error("stdout closed");
    given.push(m.id);
  };
  const messages = ["a", "b", "c"].map((id) => testMessage(id));
  await expect(
    handle({ hd, claims, log: silent }, messages, [], give),
  ).rejects.toThrow("stdout closed");
  expect(acks).toEqual([["a"]]);
  fail = false;
  await handle({ hd, claims, log: silent }, messages, [], give);
  expect(given).toEqual(["a", "b", "c"]);
  expect(acks).toEqual([["a"], ["a", "b", "c"]]);
});

test("a message with a wrong shape is acked and not delivered", async () => {
  const res = await runSteps([page(["a"], ["bad"])], 1);
  expect(res.delivered).toEqual(["a"]);
  expect(res.acks).toEqual([["a", "bad"]]);
});

test("Claims keeps only the newest IDs", () => {
  const claims = new Claims(2);
  expect(claims.claim("a")).toBe(true);
  expect(claims.claim("a")).toBe(false);
  claims.claim("b");
  claims.claim("c");
  expect(claims.claim("a")).toBe(true);
});
