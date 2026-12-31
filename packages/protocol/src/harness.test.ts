import { describe, expect, test } from "bun:test";
import {
  AgentRunnerInputSchema,
  AgentRunnerOutputLineSchema,
  CLAUDE_CODE_CAPABILITIES,
  type HarnessCapabilities,
  HarnessCapabilitiesSchema,
  type RunnerAccepts,
  RunnerAcceptsSchema,
  type RunnerHarness,
  runnerAcceptsHarness,
  runnerHarnesses,
  TURN_START_OPTIONAL_FIELDS,
  type TurnStart,
  TurnStartSchema,
  turnHarness,
  withAcceptedFields,
} from "./agent-events.ts";
import { CreateThreadRequestSchema, ThreadSchema } from "./browser-api.ts";
import { ErrorCodeSchema } from "./browser-api-auth.ts";
import {
  DEFAULT_HARNESS,
  HarnessSchema,
  harnessAllowsSubscription,
  harnessNeedsApiKeyMessage,
} from "./harness.ts";
import { TurnTokenClaimsSchema } from "./projects.ts";

// The harness of a thread and a turn (#1035 part 1, #1062).

const HARNESSES = ["claude-code", "opencode", "pi"] as const;
const BAD_HARNESSES: unknown[] = [
  "Claude-Code",
  "claude",
  "codex",
  "",
  " pi",
  null,
  1,
  ["pi"],
  { id: "pi" },
];

const start: TurnStart = {
  type: "turn.start",
  threadId: "thread-1",
  turnId: "turn-1",
  senderUserId: "user-alice",
  text: "Fix the login bug",
  resumeSessionId: null,
  model: null,
  ghToken: null,
};

const opencodeCapabilities: HarnessCapabilities = {
  subscriptionCredential: false,
  nativeMcp: true,
  projectMcpJson: false,
  worktreeSubagents: false,
  textDeltas: true,
  efforts: ["high", "max"],
};
const opencode: RunnerHarness = {
  id: "opencode",
  capabilities: opencodeCapabilities,
};

describe("HarnessSchema", () => {
  test("parses each harness and refuses other values", () => {
    for (const harness of HARNESSES) {
      expect(HarnessSchema.parse(harness)).toBe(harness);
    }
    for (const bad of BAD_HARNESSES) {
      expect(HarnessSchema.safeParse(bad).success).toBe(false);
    }
    expect(DEFAULT_HARNESS).toBe("claude-code");
  });

  test("only claude-code may use a subscription credential", () => {
    expect(harnessAllowsSubscription("claude-code")).toBe(true);
    expect(harnessAllowsSubscription("opencode")).toBe(false);
    expect(harnessAllowsSubscription("pi")).toBe(false);
  });

  test("the error code and its text name the harness and the API key", () => {
    expect(ErrorCodeSchema.parse("harness-needs-api-key")).toBe(
      "harness-needs-api-key",
    );
    expect(harnessNeedsApiKeyMessage("opencode")).toBe(
      "opencode needs an Anthropic API key. It cannot use a Claude subscription. Add an API key in Settings.",
    );
  });
});

describe("turn.start harness", () => {
  test("parses each harness, and an old turn.start without it runs claude-code", () => {
    for (const harness of HARNESSES) {
      const parsed = TurnStartSchema.parse({ ...start, harness });
      expect(parsed.harness).toBe(harness);
      expect(turnHarness(parsed)).toBe(harness);
      expect(AgentRunnerInputSchema.parse({ ...start, harness })).toEqual({
        ...start,
        harness,
      });
    }
    const old = TurnStartSchema.parse(start);
    expect(old.harness).toBeUndefined();
    expect(turnHarness(old)).toBe("claude-code");
  });

  test("refuses a bad harness and a null harness", () => {
    for (const bad of BAD_HARNESSES) {
      expect(
        TurnStartSchema.safeParse({ ...start, harness: bad }).success,
      ).toBe(false);
    }
  });

  test("is an optional field, so a runner that does not accept it does not get it", () => {
    expect(TURN_START_OPTIONAL_FIELDS).toContain("harness");
    const withHarness: TurnStart = { ...start, harness: "opencode" };
    expect(withAcceptedFields(withHarness, ["harness"])).toEqual(withHarness);
    expect(withAcceptedFields(withHarness, ["effort"])).toEqual(start);
  });
});

describe("runner.accepts harnesses", () => {
  test("parses a report with harnesses and capabilities", () => {
    const report: RunnerAccepts = {
      type: "runner.accepts",
      turnStartFields: ["harness"],
      harnesses: [
        { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
        opencode,
      ],
    };
    expect(RunnerAcceptsSchema.parse(report)).toEqual(report);
    expect(AgentRunnerOutputLineSchema.parse(report)).toEqual(report);
    expect(runnerHarnesses(RunnerAcceptsSchema.parse(report))).toEqual([
      { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
      { id: "opencode", capabilities: opencodeCapabilities },
    ]);
  });

  test("a report without harnesses, or no report, gives only claude-code", () => {
    const old = RunnerAcceptsSchema.parse({
      type: "runner.accepts",
      turnStartFields: ["effort"],
    });
    expect(old.harnesses).toBeUndefined();
    const only: ReturnType<typeof runnerHarnesses> = [
      { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
    ];
    expect(runnerHarnesses(old)).toEqual(only);
    expect(runnerHarnesses(null)).toEqual(only);
    expect(runnerAcceptsHarness(old, "claude-code")).toBe(true);
    expect(runnerAcceptsHarness(old, "opencode")).toBe(false);
    expect(runnerAcceptsHarness(null, "pi")).toBe(false);
  });

  test("claude-code has every capability and every effort", () => {
    expect(CLAUDE_CODE_CAPABILITIES).toEqual({
      subscriptionCredential: true,
      nativeMcp: true,
      projectMcpJson: true,
      worktreeSubagents: true,
      textDeltas: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  test("a runner that lists harnesses runs only those", () => {
    const report = { harnesses: [opencode] };
    expect(runnerAcceptsHarness(report, "opencode")).toBe(true);
    expect(runnerAcceptsHarness(report, "claude-code")).toBe(false);
    expect(runnerAcceptsHarness({ harnesses: [] }, "claude-code")).toBe(false);
  });

  test("ignores a harness, an effort, and a field that this control plane does not know", () => {
    const report = RunnerAcceptsSchema.parse({
      type: "runner.accepts",
      turnStartFields: [],
      futureField: true,
      harnesses: [
        {
          id: "codex",
          capabilities: { ...CLAUDE_CODE_CAPABILITIES },
        },
        {
          id: "pi",
          futureField: 1,
          capabilities: {
            ...opencodeCapabilities,
            nativeMcp: false,
            efforts: ["low", "ultra"],
            futureCapability: true,
          },
        },
      ],
    });
    expect("futureField" in report).toBe(false);
    expect(runnerHarnesses(report)).toEqual([
      {
        id: "pi",
        capabilities: {
          ...opencodeCapabilities,
          nativeMcp: false,
          efforts: ["low"],
        },
      },
    ]);
  });

  test("refuses a bad report", () => {
    const good = {
      type: "runner.accepts",
      turnStartFields: [],
      harnesses: [opencode],
    };
    const bads: unknown[] = [
      { ...good, harnesses: null },
      { ...good, harnesses: "opencode" },
      { ...good, harnesses: [opencode, opencode] },
      { ...good, harnesses: [{ id: "", capabilities: opencodeCapabilities }] },
      {
        ...good,
        harnesses: [{ id: "x".repeat(65), capabilities: opencodeCapabilities }],
      },
      { ...good, harnesses: [{ id: "opencode" }] },
      {
        ...good,
        harnesses: Array.from({ length: 17 }, (_, i) => ({
          ...opencode,
          id: `h${i}`,
        })),
      },
    ];
    for (const bad of bads) {
      expect(RunnerAcceptsSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("refuses bad capabilities", () => {
    const caps = opencodeCapabilities;
    const bads: unknown[] = [
      { ...caps, nativeMcp: "yes" },
      { ...caps, subscriptionCredential: undefined },
      { ...caps, efforts: "high" },
      { ...caps, efforts: [""] },
      { ...caps, efforts: Array.from({ length: 17 }, () => "high") },
    ];
    for (const bad of bads) {
      expect(HarnessCapabilitiesSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("turn token claims harness", () => {
  const claims = {
    turnId: "turn-1",
    threadId: "thread-1",
    senderUserId: "user-alice",
    expiresAt: "2026-12-31T12:00:00.000Z",
  };

  test("parses each harness, and old claims without it parse as claude-code", () => {
    for (const harness of HARNESSES) {
      expect(TurnTokenClaimsSchema.parse({ ...claims, harness })).toEqual({
        ...claims,
        harness,
      });
    }
    expect(TurnTokenClaimsSchema.parse(claims)).toEqual({
      ...claims,
      harness: "claude-code",
    });
  });

  test("refuses a bad harness and a null harness", () => {
    for (const bad of BAD_HARNESSES) {
      expect(
        TurnTokenClaimsSchema.safeParse({ ...claims, harness: bad }).success,
      ).toBe(false);
    }
  });
});

describe("thread harness", () => {
  const thread = {
    id: "thread-1",
    projectId: "proj-1",
    repo: "owner/repo",
    projectName: null,
    title: "A thread",
    creatorUserId: "user-alice",
    parentThreadId: null,
    depth: 0,
    kind: "thread",
    huskThreadId: null,
    members: [],
    husk: null,
    activeTurnId: null,
    turnQueued: false,
    archivedAt: null,
    deletedAt: null,
    visibility: "private",
    member: true,
    restoreFailed: null,
    notices: [],
    createdAt: "2026-12-31T12:00:00.000Z",
    updatedAt: "2026-12-31T12:00:00.000Z",
  };

  test("the view parses each harness, and an old view without it parses as claude-code", () => {
    for (const harness of HARNESSES) {
      expect(ThreadSchema.parse({ ...thread, harness }).harness).toBe(harness);
    }
    expect(ThreadSchema.parse(thread).harness).toBe("claude-code");
    for (const bad of BAD_HARNESSES) {
      expect(ThreadSchema.safeParse({ ...thread, harness: bad }).success).toBe(
        false,
      );
    }
  });

  test("the create request takes a harness, with claude-code as the default", () => {
    for (const harness of HARNESSES) {
      expect(
        CreateThreadRequestSchema.parse({ projectId: "proj-1", harness }),
      ).toEqual({ projectId: "proj-1", harness });
    }
    expect(CreateThreadRequestSchema.parse({ projectId: "proj-1" })).toEqual({
      projectId: "proj-1",
      harness: "claude-code",
    });
    for (const bad of BAD_HARNESSES) {
      expect(
        CreateThreadRequestSchema.safeParse({
          projectId: "proj-1",
          harness: bad,
        }).success,
      ).toBe(false);
    }
  });
});
