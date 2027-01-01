import { describe, expect, test } from "bun:test";
import {
  SERVER_MASK,
  SecretMask,
  type SecretMaskEntry,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";
import {
  DELTA_BUFFER_MAX_CHARS,
  DELTA_OPEN_PARTS_MAX,
  DeltaBuffers,
  holdFor,
  safeCut,
} from "./delta-mask.ts";

// Test values only.
const SECRET = "probe-delta-value-not-real";
const OTHER = "other-probe-value-also-not-real-42";
const SECRETS: SecretMaskEntry[] = [
  { name: "PROBE", value: SECRET },
  { name: "OTHER", value: OTHER },
];
const mask = new SecretMask(SECRETS, SERVER_MASK);
const hold = holdFor(SECRETS);

const delta = (
  text: string,
  partId = "p1",
  part: "text" | "thinking" = "text",
): TranscriptEvent => ({
  kind: "part.delta",
  parentCallId: null,
  partId,
  part,
  text,
});
const whole = (text: string, partId = "p1"): TranscriptEvent => ({
  kind: "text",
  parentCallId: null,
  partId,
  text,
});

/** A started turn, and a function that takes one line and gives the sent text of each part. */
function turn(secrets = SECRETS) {
  const buffers = new DeltaBuffers();
  const m = new SecretMask(secrets, SERVER_MASK);
  const h = holdFor(secrets);
  buffers.start("t1");
  let seq = 0;
  const sent = new Map<string, string>();
  const line = (...events: TranscriptEvent[]) => {
    seq += 1;
    const out = buffers.take("t1", seq, events, m, h);
    for (const item of out) {
      sent.set(item.partId, (sent.get(item.partId) ?? "") + item.text);
    }
    return out;
  };
  return { buffers, line, sent };
}

/** No part of a secret of at least 6 characters is in the text. */
function expectNoSecret(text: string) {
  for (const value of [SECRET, OTHER]) {
    for (let i = 0; i + 6 <= value.length; i++) {
      expect(text).not.toContain(value.slice(i, i + 6));
    }
  }
}

/** The pieces of `text` cut at `cuts`. */
function pieces(text: string, cuts: number[]): string[] {
  const out: string[] = [];
  let from = 0;
  for (const cut of [...cuts, text.length]) {
    out.push(text.slice(from, cut));
    from = cut;
  }
  return out;
}

describe("holdFor", () => {
  test("is the longest escaped value less one, and zero with no value", () => {
    expect(holdFor([])).toBe(0);
    expect(holdFor([{ name: "A", value: "plain-value-1234" }])).toBe(15);
    // A quote is escaped one more time at each of the 3 levels: 1, 3, 7.
    expect(holdFor([{ name: "A", value: 'quote"value-1234' }])).toBe(15 + 7);
  });

  test("is at least the longest text that the mask finds", () => {
    const value = 'multi "line"\nsecond-line-value';
    const m = new SecretMask([{ name: "A", value }], SERVER_MASK);
    let text = value;
    for (let depth = 0; depth < 3; depth++) {
      text = JSON.stringify(text).slice(1, -1);
    }
    expect(m.text(text)).toBe("[secret]");
    expect(holdFor([{ name: "A", value }])).toBe(text.length - 1);
  });
});

describe("safeCut", () => {
  test("sends all with no value, and holds back `hold` characters of plain text", () => {
    expect(safeCut("abc", mask, 0)).toBe(3);
    const text = "x".repeat(100);
    expect(safeCut(text, mask, hold)).toBe(100 - hold);
    expect(safeCut("x".repeat(hold), mask, hold)).toBe(0);
  });

  test("never cuts in a value", () => {
    const text = `${"a".repeat(80)}${SECRET}${"b".repeat(80)}`;
    const start = 80;
    const end = 80 + SECRET.length;
    for (let n = 1; n <= text.length; n++) {
      const cut = safeCut(text.slice(0, n), mask, hold);
      expect(cut <= start || cut >= end).toBe(true);
    }
  });

  test("does not split a surrogate pair", () => {
    const text = `${"a".repeat(10)}😀${"b".repeat(hold - 1)}`;
    // The cut `text.length - hold` falls between the two halves.
    expect(safeCut(text, mask, hold)).toBe(10);
  });
});

describe("DeltaBuffers", () => {
  const text = `Here: ${SECRET} and ${OTHER}, the end.`;

  test("a secret split across 2 pieces, at each place, is never sent", () => {
    for (let cut = 1; cut < text.length; cut++) {
      const t = turn();
      for (const piece of pieces(text, [cut])) t.line(delta(piece));
      expectNoSecret(t.sent.get("p1") ?? "");
    }
  });

  test("the longest value alone, split across 2 pieces at each place, is never sent", () => {
    // Only the value that sets `hold`, so no other value is near a cut.
    const secrets = [{ name: "V", value: OTHER }];
    const body = `${"x ".repeat(40)}${OTHER}${" y".repeat(40)}`;
    for (let cut = 1; cut < body.length; cut++) {
      const t = turn(secrets);
      for (const piece of pieces(body, [cut])) t.line(delta(piece));
      const sent = t.sent.get("p1") ?? "";
      expect(sent).not.toContain(OTHER);
      expect(sent).not.toContain(OTHER.slice(1));
      expect(sent).not.toContain(OTHER.slice(0, -1));
    }
  });

  test("a secret split across 3 pieces, at each pair of places, is never sent", () => {
    for (let a = 1; a < text.length; a++) {
      for (let b = a + 1; b < text.length; b++) {
        const t = turn();
        for (const piece of pieces(text, [a, b])) t.line(delta(piece));
        expectNoSecret(t.sent.get("p1") ?? "");
      }
    }
  });

  test("a secret sent one character at a time, or in pieces of each size, is never sent", () => {
    for (let size = 1; size <= 12; size++) {
      const cuts: number[] = [];
      for (let at = size; at < text.length; at += size) cuts.push(at);
      const t = turn();
      for (const piece of pieces(text, cuts)) t.line(delta(piece));
      expectNoSecret(t.sent.get("p1") ?? "");
    }
  });

  test("the sent text is the masked text of the pieces, less the held-back end", () => {
    const long = `${"word ".repeat(30)}${SECRET}${" more".repeat(30)}`;
    const t = turn();
    for (const piece of pieces(long, [7, 20, 150, 160, 161, 200])) {
      t.line(delta(piece));
    }
    const sent = t.sent.get("p1") ?? "";
    const full = mask.text(long);
    expect(full.startsWith(sent)).toBe(true);
    expect(sent).toContain("[secret]");
    // All but at most the hold-back came.
    expect(full.length - sent.length).toBeLessThanOrEqual(hold);
    expect(t.buffers.held("t1")).toBeLessThanOrEqual(hold);
  });

  test("text with no secret reaches the browser, less the hold-back", () => {
    const plain = "a".repeat(hold + 40);
    const t = turn();
    t.line(delta(plain.slice(0, 20)));
    expect(t.sent.get("p1")).toBeUndefined();
    t.line(delta(plain.slice(20)));
    expect(t.sent.get("p1")).toBe("a".repeat(40));
  });

  test("a secret at the end of the last piece is held back, and the whole block drops it", () => {
    const end = `Done. ${SECRET}`;
    const t = turn();
    for (const piece of pieces(end, [4, 10, 20])) t.line(delta(piece));
    expectNoSecret(t.sent.get("p1") ?? "");
    expect(t.buffers.held("t1")).toBeGreaterThan(0);
    t.line(whole(end));
    expect(t.buffers.held("t1")).toBe(0);
    // A late piece of a whole part is not sent.
    expect(t.line(delta(`${"x".repeat(hold * 3)}`))).toEqual([]);
  });

  test("two parts that stream at the same time keep separate buffers", () => {
    const a = `A part: ${SECRET} end of a.${" a".repeat(40)}`;
    const b = `B part: ${OTHER} end of b.${" b".repeat(40)}`;
    for (let cut = 1; cut < Math.min(a.length, b.length); cut += 3) {
      const t = turn();
      const [a1 = "", a2 = ""] = pieces(a, [cut]);
      const [b1 = "", b2 = ""] = pieces(b, [cut]);
      // Interleaved, and the two parts in one line too.
      t.line(delta(a1, "pa"), delta(b1, "pb", "thinking"));
      t.line(delta(b2, "pb", "thinking"));
      t.line(delta(a2, "pa"));
      const sentA = t.sent.get("pa") ?? "";
      const sentB = t.sent.get("pb") ?? "";
      expectNoSecret(sentA);
      expectNoSecret(sentB);
      expect(mask.text(a).startsWith(sentA)).toBe(true);
      expect(mask.text(b).startsWith(sentB)).toBe(true);
      expect(sentA.length).toBeGreaterThan(0);
      expect(sentB.length).toBeGreaterThan(0);
    }
  });

  test("a value with more than one line, and a JSON-escaped value, are not sent in pieces", () => {
    const multi = "first-line-of-value\nsecond-line-of-value";
    const secrets = [{ name: "M", value: multi }];
    const escaped = JSON.stringify(JSON.stringify(multi)).slice(1, -1);
    const body = `x ${multi} y ${escaped} z ${"pad ".repeat(60)}`;
    for (let cut = 1; cut < body.length; cut += 2) {
      const t = turn(secrets);
      for (const piece of pieces(body, [cut, Math.min(body.length, cut + 5)])) {
        t.line(delta(piece));
      }
      const sent = t.sent.get("p1") ?? "";
      expect(sent).not.toContain("first-line-of-value");
      expect(sent).not.toContain("second-line-of-value");
    }
  });

  test("the other fields of a piece are masked", () => {
    const t = turn();
    const out = t.line({
      kind: "part.delta",
      parentCallId: SECRET,
      partId: "p1",
      part: "text",
      text: "x".repeat(hold + 5),
    });
    expect(out).toEqual([
      {
        kind: "part.delta",
        parentCallId: "[secret]",
        partId: "p1",
        part: "text",
        text: "xxxxx",
      },
    ]);
  });

  test("a turn that was not started, was stopped, or ended sends no piece", () => {
    const buffers = new DeltaBuffers();
    const long = [delta("x".repeat(hold * 3))];
    expect(buffers.take("t1", 1, long, mask, hold)).toEqual([]);
    buffers.start("t1");
    expect(buffers.take("t1", 2, long, mask, hold)).toHaveLength(1);
    buffers.stop("t1");
    expect(buffers.held("t1")).toBe(0);
    expect(buffers.take("t1", 3, long, mask, hold)).toEqual([]);
    buffers.end("t1");
    expect(buffers.has("t1")).toBe(false);
    expect(buffers.take("t1", 4, long, mask, hold)).toEqual([]);
  });

  test("a line that was taken before is not taken again", () => {
    const buffers = new DeltaBuffers();
    buffers.start("t1");
    const long = [delta("x".repeat(hold * 3))];
    expect(buffers.take("t1", 5, long, mask, hold)).toHaveLength(1);
    expect(buffers.take("t1", 5, long, mask, hold)).toEqual([]);
    expect(buffers.take("t1", 4, long, mask, hold)).toEqual([]);
  });

  test("a part over the buffer limit stops the streaming of the turn", () => {
    // A value longer than the limit: nothing can be sent.
    const big = `${"v".repeat(DELTA_BUFFER_MAX_CHARS)}-not-real`;
    const secrets = [{ name: "BIG", value: big }];
    const t = turn(secrets);
    const piece = "y".repeat(16 * 1024);
    for (let i = 0; i < 4; i++) expect(t.line(delta(piece))).toEqual([]);
    expect(t.buffers.held("t1")).toBe(4 * piece.length);
    expect(t.line(delta("y"))).toEqual([]);
    expect(t.buffers.held("t1")).toBe(0);
    // The turn streams no more, also in a new part.
    expect(t.line(delta("z".repeat(big.length * 3), "p2"))).toEqual([]);
  });

  test("more open parts than the limit stop the streaming of the turn", () => {
    const t = turn();
    for (let i = 0; i < DELTA_OPEN_PARTS_MAX; i++) t.line(delta("x", `p${i}`));
    expect(t.buffers.held("t1")).toBe(DELTA_OPEN_PARTS_MAX);
    t.line(delta("x", "one-more"));
    expect(t.buffers.held("t1")).toBe(0);
    expect(t.line(delta("x".repeat(hold * 3), "p0"))).toEqual([]);
  });

  test("a whole part does not count as open", () => {
    const t = turn();
    for (let i = 0; i < DELTA_OPEN_PARTS_MAX * 2; i++) {
      t.line(delta("x", `p${i}`), whole("x", `p${i}`));
    }
    expect(t.line(delta("x".repeat(hold * 3), "last"))).toHaveLength(1);
  });
});
