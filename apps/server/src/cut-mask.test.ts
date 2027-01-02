import { describe, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  fromClaudeCode,
  JSON_ESCAPE_DEPTH,
  MASKED,
  SERVER_MASK,
  SecretMask,
  TRANSCRIPT_SUMMARY_MAX_BYTES,
  type TranscriptEvent,
  TranscriptEventSchema,
} from "@holographic-donkey/protocol";
import { CUT_FIELDS, CutMask, cutPoints, OPEN_TAIL_MIN } from "./cut-mask.ts";
import {
  CUTS,
  cutLeaks,
  expectNoPrefix,
  QUOTED,
  SECRET,
  SECRETS,
  VALUES,
} from "./test/cut-lines.ts";

/** The server path of the `events` shape: the runner's events, masked. */
function serverMask(events: TranscriptEvent[]): TranscriptEvent[] {
  const mask = new SecretMask(SECRETS, SERVER_MASK);
  const out = new CutMask(SECRETS).events(events, mask);
  for (const event of out) {
    expect(TranscriptEventSchema.safeParse(event).success).toBe(true);
  }
  return out;
}

describe("a secret that crosses a cut of fromClaudeCode() (#1140)", () => {
  for (const cut of CUTS) {
    test(cut.name, () => {
      for (const value of VALUES) {
        const keeps = [1, 3, 4, 10, 20, 40, value.length - 1];
        for (const keep of keeps.filter((k) => k < value.length)) {
          const events = fromClaudeCode(cut.line(value, keep));
          // Without the cut mask, a start of the value is at the cut.
          const plain = new SecretMask(SECRETS, SERVER_MASK).json(events);
          expect(cutLeaks(plain, value)).toBe(true);
          const out = serverMask(events);
          expect(cutLeaks(out, value)).toBe(false);
          expectNoPrefix(out, value);
        }
      }
    });
  }

  test("each case cuts a field that cutPoints() names", () => {
    for (const cut of CUTS) {
      const events = fromClaudeCode(cut.line(SECRET, 10));
      expect(events.some((event) => cutPoints(event).size > 0)).toBe(true);
    }
  });

  test("a value that the mask finds whole before the cut does not hide the cut", () => {
    // The mask makes the text shorter than the limit, but the cut is at the end.
    const events = fromClaudeCode({
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      error: `${SECRET} ${"a".repeat(2000 - SECRET.length - 4)}${SECRET}`,
    } as ClaudeCodeEvent);
    const [event] = serverMask(events);
    expect(event).toMatchObject({ kind: "retry" });
    const reason = (event as { reason: string }).reason;
    expect(reason.startsWith(`${MASKED} aaa`)).toBe(true);
    expect(reason.endsWith("aaa")).toBe(true);
  });

  test("a compaction summary at its byte limit is a cut point", () => {
    // 2 bytes under the limit, as when the next character has 3 bytes.
    const summary = `${"a".repeat(TRANSCRIPT_SUMMARY_MAX_BYTES - 4)}sk`;
    const event: TranscriptEvent = {
      kind: "compaction",
      parentCallId: null,
      phase: "end",
      summary,
    };
    expect(cutPoints(event).has("summary")).toBe(true);
    const [out] = serverMask([event]);
    expect((out as { summary: string }).summary.endsWith("aa")).toBe(true);
  });
});

describe("CutMask", () => {
  const cutMask = new CutMask(SECRETS);

  test("a tail of OPEN_TAIL_MIN or more characters goes from any string", () => {
    const text: TranscriptEvent = {
      kind: "text",
      parentCallId: null,
      partId: "p1",
      text: `the key is ${SECRET.slice(0, OPEN_TAIL_MIN)}`,
    };
    const tool: TranscriptEvent = {
      kind: "tool.call",
      parentCallId: null,
      callId: "toolu_1",
      name: "Bash",
      toolKind: "shell",
      input: { command: "echo", nested: [{ arg: `x ${SECRET.slice(0, 12)}` }] },
    };
    const [outText, outTool] = serverMask([text, tool]);
    expect(outText).toEqual({ ...text, text: "the key is " });
    expect((outTool as { input: unknown }).input).toEqual({
      command: "echo",
      nested: [{ arg: "x " }],
    });
  });

  test("a shorter tail stays in a string that is not at a cut point", () => {
    const text = `ends with ${SECRET.slice(0, OPEN_TAIL_MIN - 1)}`;
    const event: TranscriptEvent = {
      kind: "notice",
      parentCallId: null,
      text,
    };
    expect(serverMask([event])).toEqual([event]);
  });

  test("text that does not end with a start of a value stays as it is", () => {
    const event: TranscriptEvent = {
      kind: "prompt",
      parentCallId: null,
      text: `before ${SECRET.slice(1, 10)} after sk-test`,
    };
    // `sk-test` is 7 characters of the start: it goes.
    expect(serverMask([event])).toEqual([
      { ...event, text: `before ${SECRET.slice(1, 10)} after ` },
    ]);
    const other = { ...event, text: "no value here" };
    expect(serverMask([other])).toEqual([other]);
  });

  test("a whole value is masked, not cut", () => {
    const event: TranscriptEvent = {
      kind: "prompt",
      parentCallId: null,
      text: `key ${SECRET}`,
    };
    expect(serverMask([event])).toEqual([{ ...event, text: `key ${MASKED}` }]);
  });

  test("a text that is all tail becomes MASKED, so a field that must not be empty stays valid", () => {
    const event: TranscriptEvent = {
      kind: "tool.call",
      parentCallId: null,
      callId: "toolu_1",
      name: SECRET.slice(0, 10),
      toolKind: "other",
      input: {},
    };
    expect(serverMask([event])).toEqual([{ ...event, name: MASKED }]);
  });

  test("the tail finds the longest start, also when the start repeats in it", () => {
    const mask = new CutMask([{ name: "A", value: "abab-abac-not-real" }]);
    expect(mask.tail("xx abab-aba")).toBe("abab-aba".length);
    expect(mask.tail("xx abab-abab")).toBe("abab".length);
    expect(mask.tail("xx abab-abac-not-rea")).toBe("abab-abac-not-rea".length);
    expect(mask.tail("xx")).toBe(0);
  });

  test("lines and trimmed values are found as the mask finds them", () => {
    const mask = new CutMask([
      { name: "KEY", value: "  line-one-not-real\nline-two-not-real  " },
    ]);
    expect(mask.tail("x line-one-no")).toBe("line-one-no".length);
    expect(mask.tail("x line-two-no")).toBe("line-two-no".length);
    // The escaped value, as in a JSON string.
    expect(mask.tail("x line-one-not-real\\nline-tw")).toBe(
      "line-one-not-real\\nline-tw".length,
    );
  });

  test("each JSON escape depth that the mask finds is found", () => {
    let text = QUOTED;
    for (let depth = 1; depth <= JSON_ESCAPE_DEPTH; depth++) {
      text = JSON.stringify(text).slice(1, -1);
      const start = text.slice(0, text.length - 2);
      expect(cutMask.tail(`x ${start}`)).toBe(start.length);
    }
  });

  test("a value that the mask skips is not cut either", () => {
    const mask = new CutMask([
      { name: "SHORT", value: "pr0be!" },
      { name: "WORD", value: "password" },
    ]);
    expect(mask.tail("x pr0b")).toBe(0);
    expect(mask.tail("x passw")).toBe(0);
  });

  test("with no values, the events are the masked events", () => {
    const event: TranscriptEvent = {
      kind: "prompt",
      parentCallId: null,
      text: "sk-test",
    };
    const none = new CutMask([]);
    expect(none.events([event], new SecretMask([], SERVER_MASK))).toEqual([
      event,
    ]);
  });

  test("object keys are not cut", () => {
    const event: TranscriptEvent = {
      kind: "tool.call",
      parentCallId: null,
      callId: "toolu_1",
      name: "Bash",
      toolKind: "shell",
      input: { [SECRET.slice(0, 3)]: 1 },
    };
    expect(
      cutMask.events([event], new SecretMask(SECRETS, SERVER_MASK)),
    ).toEqual([event]);
  });
});

describe("CUT_FIELDS", () => {
  // A valid event of each kind, to set one field of CUT_FIELDS in it.
  const base: Partial<Record<TranscriptEvent["kind"], TranscriptEvent>> = {
    session: {
      kind: "session",
      parentCallId: null,
      harness: "claude-code",
      harnessVersion: "1",
      sessionId: "s1",
      model: "m",
    },
    "tool.call": {
      kind: "tool.call",
      parentCallId: null,
      callId: "c1",
      name: "n",
      toolKind: "other",
      input: {},
    },
    "tool.progress": {
      kind: "tool.progress",
      parentCallId: null,
      callId: "c1",
    },
    step: { kind: "step", parentCallId: null, usage: { input: 0, output: 0 } },
    retry: { kind: "retry", parentCallId: null, attempt: 1, reason: "" },
    compaction: { kind: "compaction", parentCallId: null, phase: "end" },
    notice: { kind: "notice", parentCallId: null, text: "" },
    result: { kind: "result", parentCallId: null, isError: false },
    raw: {
      kind: "raw",
      parentCallId: null,
      harness: "claude-code",
      type: "t",
      value: null,
    },
  };

  test("each limit is the limit of the contract", () => {
    for (const [kind, fields] of Object.entries(CUT_FIELDS)) {
      const event = base[kind as TranscriptEvent["kind"]];
      expect(event).toBeDefined();
      for (const [field, limit] of Object.entries(fields ?? {})) {
        const at = { ...event, [field]: "a".repeat(limit) };
        const over = { ...event, [field]: "a".repeat(limit + 1) };
        expect(TranscriptEventSchema.safeParse(at).success).toBe(true);
        expect(TranscriptEventSchema.safeParse(over).success).toBe(false);
      }
    }
  });
});
